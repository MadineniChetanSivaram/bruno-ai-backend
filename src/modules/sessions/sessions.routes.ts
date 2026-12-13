import { and, desc, eq, gte, lte } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import {
  exercises,
  programs,
  routineExercises,
  routines,
  sessionSets,
  workoutSessions,
} from '../../db/schema.js';
import { authGuard } from '../../middleware/authGuard.js';
import {
  parseUpperRepBound,
  roundToPlateIncrement,
} from '../../services/biomechanics.js';
import { fail, ok } from '../../utils/response.js';
import { createAndSendNotification } from '../notifications/notifications.service.js';
import { hydrateProgram } from '../programs/programs.service.js';

const sessionIdParamSchema = z.object({ sessionId: z.string().uuid() });
const routineIdParamSchema = z.object({ routineId: z.string().uuid() });

const startSessionSchema = z.object({
  routineId: z.string().uuid().nullable().optional(),
  notes: z.string().max(500).optional(),
});

const logSetSchema = z.object({
  routineExerciseId: z.string().uuid().optional(),
  exerciseId: z.string().min(1),
  exerciseName: z.string().optional(),
  primaryMuscleGroup: z.string().optional(),
  setNumber: z.coerce.number().int().min(1).max(30).default(1),
  reps: z.coerce.number().int().min(0).max(200),
  weightKg: z.coerce.number().min(0).max(1000),
  rpe: z.coerce.number().min(1).max(10).optional(),
  isCompleted: z.boolean().optional().default(true),
});

const finishSessionSchema = z.object({
  perceivedRpe: z.coerce.number().min(1).max(10).nullable().optional(),
  jointSoreness: z
    .union([
      z.enum(['none', 'mild', 'moderate', 'severe']),
      z.coerce.number().min(0).max(10),
    ])
    .nullable()
    .optional(),
  notes: z.string().max(1000).optional(),
  completedAt: z.string().datetime().optional(),
});

const completeRoutineSchema = z.object({
  rpe: z.coerce.number().min(1).max(10).default(8),
  jointSoreness: z.enum(['none', 'mild', 'moderate', 'severe']).default('none'),
  notes: z.string().max(1000).optional(),
  completedDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'completedDate must be YYYY-MM-DD')
    .optional(),
  completedAt: z.string().datetime().optional(),
  completedExercisesData: z
    .array(
      z.object({
        exerciseId: z.string(),
        actualReps: z.coerce.number().int().min(0),
        actualWeightKg: z.coerce.number().min(0),
      }),
    )
    .optional(),
});

function resolveTargetCompletedAt(
  now: Date,
  completedDate?: string,
  completedAt?: string,
): Date {
  if (completedAt) {
    const parsed = new Date(completedAt);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() <= now.getTime() + 86400_000) {
      return parsed;
    }
  }
  if (completedDate) {
    const parsed = new Date(`${completedDate}T12:00:00.000Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() <= now.getTime() + 86400_000) {
      return parsed;
    }
  }
  return now;
}

function normalizeSoreness(
  raw: 'none' | 'mild' | 'moderate' | 'severe' | number | null | undefined,
): 'none' | 'mild' | 'moderate' | 'severe' {
  if (raw === null || raw === undefined) return 'none';
  if (typeof raw === 'number') {
    if (raw <= 1) return 'none';
    if (raw <= 4) return 'mild';
    if (raw <= 7) return 'moderate';
    return 'severe';
  }
  return raw;
}

async function applyOverloadToFutureWeeks(params: {
  userId: string;
  programId: string;
  currentWeek: number;
  routineId: string;
}): Promise<void> {
  const completedRx = await db
    .select({ rx: routineExercises, ex: exercises })
    .from(routineExercises)
    .innerJoin(exercises, eq(routineExercises.exerciseId, exercises.id))
    .where(eq(routineExercises.routineId, params.routineId));

  const nextWeekRoutines = await db
    .select()
    .from(routines)
    .where(
      and(
        eq(routines.programId, params.programId),
        eq(routines.weekNumber, params.currentWeek + 1),
      ),
    );

  if (nextWeekRoutines.length === 0) return;

  for (const { rx, ex } of completedRx) {
    const upperBound = parseUpperRepBound(rx.targetReps);
    const achievedReps = rx.actualRepsAchieved ?? upperBound;
    if (achievedReps >= upperBound) {
      const bump =
        ex.primaryMuscleGroup === 'quads' || ex.primaryMuscleGroup === 'hamstrings'
          ? 5
          : 2.5;
      const newWeight = roundToPlateIncrement(
        (rx.actualWeightKg ?? rx.targetWeightKg) + bump,
      );

      for (const nextRoutine of nextWeekRoutines) {
        await db
          .update(routineExercises)
          .set({ targetWeightKg: newWeight, updatedAt: new Date() })
          .where(
            and(
              eq(routineExercises.routineId, nextRoutine.id),
              eq(routineExercises.exerciseId, ex.id),
            ),
          );
      }
    }
  }
}

export async function sessionsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.post(
    '/sessions/start',
    {
      schema: {
        tags: ['Workout Sessions'],
        summary: 'Start an active workout session',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = startSessionSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid payload', parsed.error.issues));
      }

      const [existingActive] = await db
        .select()
        .from(workoutSessions)
        .where(
          and(
            eq(workoutSessions.userId, request.userId!),
            eq(workoutSessions.status, 'in_progress'),
          ),
        )
        .limit(1);

      if (existingActive) {
        return reply.status(200).send(ok(existingActive));
      }

      let programId: string | null = null;
      let splitName = 'Freestyle Session';
      let splitCategory = 'Full Body';
      let routineId: string | null = parsed.data.routineId ?? null;

      if (routineId) {
        const [routine] = await db
          .select()
          .from(routines)
          .where(and(eq(routines.id, routineId), eq(routines.userId, request.userId!)))
          .limit(1);
        if (routine) {
          programId = routine.programId;
          splitName = routine.splitName;
          splitCategory = routine.splitCategory;
        } else {
          routineId = null;
        }
      }

      const [created] = await db
        .insert(workoutSessions)
        .values({
          userId: request.userId!,
          programId,
          routineId,
          splitName,
          splitCategory,
          status: 'in_progress',
          startedAt: new Date(),
          notes: parsed.data.notes ?? null,
        })
        .returning();

      return reply.status(201).send(ok(created));
    },
  );

  app.get(
    '/sessions/active',
    {
      schema: {
        tags: ['Workout Sessions'],
        summary: 'Get currently active in-progress workout session',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const [active] = await db
        .select()
        .from(workoutSessions)
        .where(
          and(
            eq(workoutSessions.userId, request.userId!),
            eq(workoutSessions.status, 'in_progress'),
          ),
        )
        .orderBy(desc(workoutSessions.startedAt))
        .limit(1);

      if (!active) {
        return reply.status(200).send(ok(null));
      }

      const sets = await db
        .select()
        .from(sessionSets)
        .where(eq(sessionSets.sessionId, active.id));

      return reply.status(200).send(ok({ ...active, sets }));
    },
  );

  app.post(
    '/sessions/:sessionId/sets',
    {
      schema: {
        tags: ['Workout Sessions'],
        summary: 'Log a set for an active workout session',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedParam = sessionIdParamSchema.safeParse(request.params);
      if (!parsedParam.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid session ID', parsedParam.error.issues));
      }

      const parsedBody = logSetSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid set payload', parsedBody.error.issues));
      }

      const [session] = await db
        .select()
        .from(workoutSessions)
        .where(
          and(
            eq(workoutSessions.id, parsedParam.data.sessionId),
            eq(workoutSessions.userId, request.userId!),
          ),
        )
        .limit(1);

      if (!session) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Session not found', []));
      }

      const [ex] = await db
        .select()
        .from(exercises)
        .where(eq(exercises.id, parsedBody.data.exerciseId))
        .limit(1);

      const [createdSet] = await db
        .insert(sessionSets)
        .values({
          sessionId: session.id,
          routineExerciseId: parsedBody.data.routineExerciseId ?? null,
          exerciseId: parsedBody.data.exerciseId,
          exerciseName: parsedBody.data.exerciseName || ex?.name || 'Exercise',
          primaryMuscleGroup:
            parsedBody.data.primaryMuscleGroup || ex?.primaryMuscleGroup || 'chest',
          setNumber: parsedBody.data.setNumber,
          reps: parsedBody.data.reps,
          weightKg: parsedBody.data.weightKg,
          rpe: parsedBody.data.rpe ?? 8,
          isCompleted: parsedBody.data.isCompleted,
        })
        .returning();

      return reply.status(201).send(ok(createdSet));
    },
  );

  app.post(
    '/sessions/:sessionId/finish',
    {
      schema: {
        tags: ['Workout Sessions'],
        summary: 'Finish an active workout session and apply progressive overload',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedParam = sessionIdParamSchema.safeParse(request.params);
      if (!parsedParam.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid session ID', parsedParam.error.issues));
      }

      const parsedBody = finishSessionSchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid finish payload', parsedBody.error.issues));
      }

      const [session] = await db
        .select()
        .from(workoutSessions)
        .where(
          and(
            eq(workoutSessions.id, parsedParam.data.sessionId),
            eq(workoutSessions.userId, request.userId!),
          ),
        )
        .limit(1);

      if (!session) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Session not found', []));
      }

      const sets = await db
        .select()
        .from(sessionSets)
        .where(eq(sessionSets.sessionId, session.id));

      let totalVolumeKg = 0;
      let totalReps = 0;
      for (const s of sets) {
        if (s.isCompleted) {
          totalVolumeKg += s.reps * s.weightKg;
          totalReps += s.reps;
        }
      }

      const completedAt = parsedBody.data.completedAt
        ? new Date(parsedBody.data.completedAt)
        : new Date();
      const durationMinutes = Math.max(
        1,
        Math.round((completedAt.getTime() - session.startedAt.getTime()) / 60000),
      );
      const soreness = normalizeSoreness(parsedBody.data.jointSoreness);

      const [updated] = await db
        .update(workoutSessions)
        .set({
          status: 'completed',
          completedAt,
          durationMinutes,
          totalVolumeKg: Math.round(totalVolumeKg),
          totalReps,
          perceivedRpe: parsedBody.data.perceivedRpe ?? 8,
          jointSoreness: soreness,
          notes: parsedBody.data.notes ?? session.notes,
          updatedAt: new Date(),
        })
        .where(eq(workoutSessions.id, session.id))
        .returning();

      if (session.routineId) {
        const [routine] = await db
          .update(routines)
          .set({
            isCompleted: true,
            completedAt,
            userRpeRating: parsedBody.data.perceivedRpe ?? 8,
            jointSoreness: soreness,
            sessionNotes: parsedBody.data.notes ?? null,
            updatedAt: new Date(),
          })
          .where(eq(routines.id, session.routineId))
          .returning();

        if (routine) {
          await applyOverloadToFutureWeeks({
            userId: request.userId!,
            programId: routine.programId,
            currentWeek: routine.weekNumber,
            routineId: routine.id,
          });
        }
      }

      return reply.status(200).send(ok(updated));
    },
  );

  app.post(
    '/sessions/:sessionId/cancel',
    {
      schema: {
        tags: ['Workout Sessions'],
        summary: 'Cancel an active workout session',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedParam = sessionIdParamSchema.safeParse(request.params);
      if (!parsedParam.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid session ID', parsedParam.error.issues));
      }

      const [updated] = await db
        .update(workoutSessions)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(
          and(
            eq(workoutSessions.id, parsedParam.data.sessionId),
            eq(workoutSessions.userId, request.userId!),
          ),
        )
        .returning();

      if (!updated) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Session not found', []));
      }

      return reply.status(200).send(ok(updated));
    },
  );

  app.post(
    '/sessions/complete-routine/:routineId',
    {
      schema: {
        tags: ['Workout Sessions'],
        summary: 'Complete a prescribed routine in one call, log sets, and trigger overload',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedParam = routineIdParamSchema.safeParse(request.params);
      if (!parsedParam.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid routine ID', parsedParam.error.issues));
      }

      const parsedBody = completeRoutineSchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid completion payload', parsedBody.error.issues));
      }

      const [routine] = await db
        .select()
        .from(routines)
        .where(
          and(
            eq(routines.id, parsedParam.data.routineId),
            eq(routines.userId, request.userId!),
          ),
        )
        .limit(1);

      if (!routine) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Routine not found', []));
      }

      const rxRows = await db
        .select({ rx: routineExercises, ex: exercises })
        .from(routineExercises)
        .innerJoin(exercises, eq(routineExercises.exerciseId, exercises.id))
        .where(eq(routineExercises.routineId, routine.id));

      const now = new Date();
      const targetCompletedAt = resolveTargetCompletedAt(
        now,
        parsedBody.data.completedDate,
        parsedBody.data.completedAt,
      );
      const isBackdatedCompletion =
        targetCompletedAt.toISOString().slice(0, 10) !== now.toISOString().slice(0, 10);
      let totalVolumeKg = 0;
      let totalReps = 0;

      const setsToInsert: Array<{
        routineExerciseId: string;
        exerciseId: string;
        exerciseName: string;
        primaryMuscleGroup: string;
        setNumber: number;
        reps: number;
        weightKg: number;
        rpe: number;
      }> = [];

      for (const { rx, ex } of rxRows) {
        const logged = parsedBody.data.completedExercisesData?.find(
          (c) => c.exerciseId === rx.id || c.exerciseId === ex.id,
        );
        const reps =
          logged?.actualReps ??
          rx.actualRepsAchieved ??
          parseUpperRepBound(rx.targetReps);
        const weightKg =
          logged?.actualWeightKg ?? rx.actualWeightKg ?? rx.targetWeightKg;

        await db
          .update(routineExercises)
          .set({
            isCompleted: true,
            actualRepsAchieved: reps,
            actualWeightKg: weightKg,
            updatedAt: now,
          })
          .where(eq(routineExercises.id, rx.id));

        totalVolumeKg += rx.targetSets * reps * weightKg;
        totalReps += rx.targetSets * reps;

        for (let s = 1; s <= rx.targetSets; s++) {
          setsToInsert.push({
            routineExerciseId: rx.id,
            exerciseId: ex.id,
            exerciseName: ex.name,
            primaryMuscleGroup: ex.primaryMuscleGroup,
            setNumber: s,
            reps,
            weightKg,
            rpe: parsedBody.data.rpe,
          });
        }
      }

      if (!isBackdatedCompletion || !routine.isCompleted) {
        await db
          .update(routines)
          .set({
            isCompleted: true,
            completedAt: targetCompletedAt,
            userRpeRating: parsedBody.data.rpe,
            jointSoreness: parsedBody.data.jointSoreness,
            sessionNotes: parsedBody.data.notes ?? null,
            updatedAt: now,
          })
          .where(eq(routines.id, routine.id));
      }

      const [session] = await db
        .insert(workoutSessions)
        .values({
          userId: request.userId!,
          programId: routine.programId,
          routineId: routine.id,
          splitName: routine.splitName,
          splitCategory: routine.splitCategory,
          status: 'completed',
          startedAt: targetCompletedAt,
          completedAt: targetCompletedAt,
          durationMinutes: routine.estimatedDurationMin,
          totalVolumeKg: Math.round(totalVolumeKg),
          totalReps,
          perceivedRpe: parsedBody.data.rpe,
          jointSoreness: parsedBody.data.jointSoreness,
          notes: parsedBody.data.notes ?? null,
        })
        .returning();

      if (setsToInsert.length > 0) {
        await db.insert(sessionSets).values(
          setsToInsert.map((s) => ({
            sessionId: session.id,
            ...s,
            isCompleted: true,
            completedAt: targetCompletedAt,
          })),
        );
      }

      // Check deload trigger on severe joint soreness
      if (parsedBody.data.jointSoreness === 'severe') {
        await db
          .update(programs)
          .set({ isDeloadWeek: true, updatedAt: now })
          .where(eq(programs.id, routine.programId));
      }

      await applyOverloadToFutureWeeks({
        userId: request.userId!,
        programId: routine.programId,
        currentWeek: routine.weekNumber,
        routineId: routine.id,
      });

      const hydrated = await hydrateProgram(routine.programId);

      void createAndSendNotification({
        userId: request.userId!,
        type: 'streak',
        title: `Workout Complete: ${routine.splitName}`,
        body:
          parsedBody.data.jointSoreness === 'severe'
            ? `Logged ${Math.round(totalVolumeKg)} kg total volume. Next week switched to deload for joint recovery.`
            : `Logged ${Math.round(totalVolumeKg)} kg total volume across ${totalReps} reps.`,
        data: { screen: 'stats', sessionId: session.id },
      });

      return reply.status(200).send(ok({ session, program: hydrated }));
    },
  );

  app.post(
    '/sessions/toggle-routine/:routineId',
    {
      schema: {
        tags: ['Workout Sessions'],
        summary: 'Toggle routine completion status and sync session log',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedParam = routineIdParamSchema.safeParse(request.params);
      if (!parsedParam.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid routine ID', parsedParam.error.issues));
      }

      const [routine] = await db
        .select()
        .from(routines)
        .where(
          and(
            eq(routines.id, parsedParam.data.routineId),
            eq(routines.userId, request.userId!),
          ),
        )
        .limit(1);

      if (!routine) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Routine not found', []));
      }

      const nextCompleted = !routine.isCompleted;
      const now = new Date();

      await db
        .update(routines)
        .set({
          isCompleted: nextCompleted,
          completedAt: nextCompleted ? now : null,
          updatedAt: now,
        })
        .where(eq(routines.id, routine.id));

      await db
        .update(routineExercises)
        .set({ isCompleted: nextCompleted, updatedAt: now })
        .where(eq(routineExercises.routineId, routine.id));

      if (nextCompleted) {
        const rxRows = await db
          .select({ rx: routineExercises, ex: exercises })
          .from(routineExercises)
          .innerJoin(exercises, eq(routineExercises.exerciseId, exercises.id))
          .where(eq(routineExercises.routineId, routine.id));

        let totalVolumeKg = 0;
        let totalReps = 0;
        for (const { rx } of rxRows) {
          const reps = rx.actualRepsAchieved ?? parseUpperRepBound(rx.targetReps);
          const wt = rx.actualWeightKg ?? rx.targetWeightKg;
          totalVolumeKg += rx.targetSets * reps * wt;
          totalReps += rx.targetSets * reps;
        }

        const [session] = await db
          .insert(workoutSessions)
          .values({
            userId: request.userId!,
            programId: routine.programId,
            routineId: routine.id,
            splitName: routine.splitName,
            splitCategory: routine.splitCategory,
            status: 'completed',
            startedAt: now,
            completedAt: now,
            durationMinutes: routine.estimatedDurationMin,
            totalVolumeKg: Math.round(totalVolumeKg),
            totalReps,
            perceivedRpe: 8,
            jointSoreness: 'none',
          })
          .returning();

        const setsToInsert: Array<typeof sessionSets.$inferInsert> = [];
        for (const { rx, ex } of rxRows) {
          const reps = rx.actualRepsAchieved ?? parseUpperRepBound(rx.targetReps);
          const wt = rx.actualWeightKg ?? rx.targetWeightKg;
          for (let s = 1; s <= rx.targetSets; s++) {
            setsToInsert.push({
              sessionId: session.id,
              routineExerciseId: rx.id,
              exerciseId: ex.id,
              exerciseName: ex.name,
              primaryMuscleGroup: ex.primaryMuscleGroup,
              setNumber: s,
              reps,
              weightKg: wt,
              rpe: rx.targetRpe,
              isCompleted: true,
              completedAt: now,
            });
          }
        }
        if (setsToInsert.length > 0) {
          await db.insert(sessionSets).values(setsToInsert);
        }
      } else {
        await db
          .delete(workoutSessions)
          .where(
            and(
              eq(workoutSessions.routineId, routine.id),
              eq(workoutSessions.userId, request.userId!),
            ),
          );
      }

      const hydrated = await hydrateProgram(routine.programId);
      return reply.status(200).send(ok({ isCompleted: nextCompleted, program: hydrated }));
    },
  );

  app.get(
    '/sessions',
    {
      schema: {
        tags: ['Workout Sessions'],
        summary: 'List historical workout sessions',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { from, to } = request.query as { from?: string; to?: string };
      const conditions = [eq(workoutSessions.userId, request.userId!)];
      if (from) conditions.push(gte(workoutSessions.startedAt, new Date(from)));
      if (to) conditions.push(lte(workoutSessions.startedAt, new Date(to)));

      const list = await db
        .select()
        .from(workoutSessions)
        .where(and(...conditions))
        .orderBy(desc(workoutSessions.startedAt))
        .limit(200);

      return reply.status(200).send(ok(list));
    },
  );

  app.get(
    '/sessions/:sessionId',
    {
      schema: {
        tags: ['Workout Sessions'],
        summary: 'Get workout session details with logged sets',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedParam = sessionIdParamSchema.safeParse(request.params);
      if (!parsedParam.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid session ID', parsedParam.error.issues));
      }

      const [session] = await db
        .select()
        .from(workoutSessions)
        .where(
          and(
            eq(workoutSessions.id, parsedParam.data.sessionId),
            eq(workoutSessions.userId, request.userId!),
          ),
        )
        .limit(1);

      if (!session) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Session not found', []));
      }

      const sets = await db
        .select()
        .from(sessionSets)
        .where(eq(sessionSets.sessionId, session.id));

      return reply.status(200).send(ok({ ...session, sets }));
    },
  );
}
