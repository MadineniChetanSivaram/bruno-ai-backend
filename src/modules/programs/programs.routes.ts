import { and, desc, eq, isNull, or } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import {
  exercises,
  programs,
  routineExercises,
  routines,
  sessionSets,
  users,
  workoutSessions,
} from '../../db/schema.js';
import { authGuard } from '../../middleware/authGuard.js';
import {
  isEquipmentAvailable,
  isSafeFromInjuries,
  parseUpperRepBound,
} from '../../services/biomechanics.js';
import { fail, ok } from '../../utils/response.js';
import {
  createCustomExerciseIfNeeded,
  generateProgramForUser,
  getActiveProgramForUser,
  getUserActiveGymAndConstraints,
  hydrateProgram,
} from './programs.service.js';

const uuidParamSchema = z.object({ id: z.string().uuid() });
const routineExerciseParamSchema = z.object({
  routineId: z.string().uuid(),
  id: z.string().uuid(),
});
const routineParamSchema = z.object({ routineId: z.string().uuid() });

const generateProgramSchema = z.object({
  name: z.string().trim().max(255).optional(),
  splitType: z.string().optional(),
  goal: z.enum(['strength', 'muscle', 'fitness', 'recomp']).optional(),
  experienceLevel: z.enum(['beginner', 'intermediate', 'advanced']).optional(),
  trainingDaysPerWeek: z.coerce.number().int().min(3).max(6).optional(),
  daysPerWeek: z.coerce.number().int().min(3).max(6).optional(),
  durationWeeks: z.coerce.number().int().min(1).max(12).optional(),
  targetSessionDurationMinutes: z.coerce.number().int().min(20).max(120).optional(),
  sessionDurationMinutes: z.coerce.number().int().min(20).max(120).optional(),
  gymProfileId: z.string().uuid().nullable().optional(),
});

const addRoutineExerciseSchema = z.object({
  exerciseId: z.string().optional(),
  name: z.string().trim().min(1).max(200),
  targetSets: z.coerce.number().int().min(1).max(12).optional().default(3),
  targetReps: z.string().trim().min(1).max(32).optional().default('10 - 12'),
  weightKg: z.coerce.number().min(0).max(500).optional().default(20),
  targetRpe: z.coerce.number().min(1).max(10).optional().default(8),
  primaryMuscle: z.string().optional(),
  movementPattern: z.string().optional(),
});

const swapSchema = z.object({
  newExerciseId: z.string().min(1),
  applyToProgram: z.boolean().optional().default(true),
});

const weeklyScheduleSchema = z.object({
  schedule: z.record(z.string(), z.string()),
});

export async function programsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.post(
    '/programs/generate',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'Generate personalized periodized workout program',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = generateProgramSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid program parameters', parsed.error.issues));
      }

      const d = parsed.data;
      const program = await generateProgramForUser({
        userId: request.userId!,
        gymProfileId: d.gymProfileId,
        goal: d.goal,
        experienceLevel: d.experienceLevel,
        daysPerWeek: d.daysPerWeek ?? d.trainingDaysPerWeek,
        sessionDurationMinutes:
          d.sessionDurationMinutes ?? d.targetSessionDurationMinutes,
        durationWeeks: d.durationWeeks,
        name: d.name,
      });

      if (!program) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'User not found', []));
      }

      return reply.status(201).send(ok(program));
    },
  );

  app.get(
    '/programs',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'List all non-deleted user workout programs',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const list = await db
        .select()
        .from(programs)
        .where(and(eq(programs.userId, request.userId!), isNull(programs.deletedAt)))
        .orderBy(desc(programs.isActive), desc(programs.createdAt));

      return reply.status(200).send(ok(list));
    },
  );

  app.get(
    '/programs/active',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'Get active hydrated program with routines and exercises',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      let active = await getActiveProgramForUser(request.userId!);
      if (!active) {
        active = await generateProgramForUser({ userId: request.userId! });
      }
      return reply.status(200).send(ok(active));
    },
  );

  app.get(
    '/programs/:id',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'Get hydrated program by ID',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = uuidParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid program ID', parsed.error.issues));
      }

      const [own] = await db
        .select()
        .from(programs)
        .where(
          and(
            eq(programs.id, parsed.data.id),
            eq(programs.userId, request.userId!),
            isNull(programs.deletedAt),
          ),
        )
        .limit(1);

      if (!own) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Program not found', []));
      }

      const hydrated = await hydrateProgram(own.id);
      return reply.status(200).send(ok(hydrated));
    },
  );

  app.patch(
    '/programs/:id/activate',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'Activate a program',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = uuidParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid program ID', parsed.error.issues));
      }

      const [target] = await db
        .select()
        .from(programs)
        .where(
          and(
            eq(programs.id, parsed.data.id),
            eq(programs.userId, request.userId!),
            isNull(programs.deletedAt),
          ),
        )
        .limit(1);

      if (!target) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Program not found', []));
      }

      await db
        .update(programs)
        .set({ isActive: false, updatedAt: new Date() })
        .where(and(eq(programs.userId, request.userId!), isNull(programs.deletedAt)));

      await db
        .update(programs)
        .set({ isActive: true, updatedAt: new Date() })
        .where(eq(programs.id, target.id));

      const hydrated = await hydrateProgram(target.id);
      return reply.status(200).send(ok(hydrated));
    },
  );

  app.put(
    '/schedule/weekly',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'Update Mon-Sun weekly routine schedule',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = weeklyScheduleSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid schedule payload', parsed.error.issues));
      }

      const normalized: Record<number, string> = {};
      for (const [k, v] of Object.entries(parsed.data.schedule)) {
        const idx = Number(k);
        if (!Number.isNaN(idx) && idx >= 0 && idx <= 6) {
          normalized[idx] = v;
        }
      }

      const [updated] = await db
        .update(users)
        .set({ weeklySchedule: normalized, updatedAt: new Date() })
        .where(eq(users.id, request.userId!))
        .returning({ weeklySchedule: users.weeklySchedule });

      return reply.status(200).send(ok(updated?.weeklySchedule || normalized));
    },
  );

  app.post(
    '/routines/:routineId/exercises',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'Add an exercise to a routine',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedParams = routineParamSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid routine ID', parsedParams.error.issues));
      }

      const parsedBody = addRoutineExerciseSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid exercise payload', parsedBody.error.issues));
      }

      const [routine] = await db
        .select()
        .from(routines)
        .where(
          and(
            eq(routines.id, parsedParams.data.routineId),
            eq(routines.userId, request.userId!),
          ),
        )
        .limit(1);

      if (!routine) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Routine not found', []));
      }

      const exDef = await createCustomExerciseIfNeeded({
        userId: request.userId!,
        exerciseId: parsedBody.data.exerciseId,
        name: parsedBody.data.name,
        primaryMuscle: parsedBody.data.primaryMuscle,
        movementPattern: parsedBody.data.movementPattern,
      });

      const existingCount = await db
        .select({ id: routineExercises.id })
        .from(routineExercises)
        .where(eq(routineExercises.routineId, routine.id));

      const [created] = await db
        .insert(routineExercises)
        .values({
          routineId: routine.id,
          exerciseId: exDef.id,
          userId: request.userId!,
          sortOrder: existingCount.length,
          targetSets: parsedBody.data.targetSets,
          targetReps: parsedBody.data.targetReps,
          targetWeightKg: parsedBody.data.weightKg,
          targetRpe: parsedBody.data.targetRpe,
          cueNote: exDef.cueNote || 'Added to workout',
          isCompleted: false,
        })
        .returning();

      return reply.status(201).send(
        ok({
          id: created.id,
          exerciseId: exDef.id,
          name: exDef.name,
          primaryMuscle: exDef.primaryMuscleGroup,
          movementPattern: exDef.movementPattern,
          requiredEquipment: exDef.requiredEquipment,
          targetSets: created.targetSets,
          targetReps: created.targetReps,
          targetWeightKg: created.targetWeightKg,
          targetRpe: created.targetRpe,
          cueNote: created.cueNote,
          isCompleted: created.isCompleted,
          image: exDef.image,
          gifUrl: exDef.gifUrl,
          cdnImageUrl: exDef.cdnImageUrl,
          cdnGifUrl: exDef.cdnGifUrl,
          instructionSteps: exDef.instructionSteps,
        }),
      );
    },
  );

  app.delete(
    '/routines/:routineId/exercises/:id',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'Remove an exercise from a routine',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = routineExerciseParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid parameters', parsed.error.issues));
      }

      const [deleted] = await db
        .delete(routineExercises)
        .where(
          and(
            eq(routineExercises.id, parsed.data.id),
            eq(routineExercises.routineId, parsed.data.routineId),
            eq(routineExercises.userId, request.userId!),
          ),
        )
        .returning({ id: routineExercises.id });

      if (!deleted) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Routine exercise not found', []));
      }

      return reply.status(200).send(ok({ deleted: true, id: deleted.id }));
    },
  );

  app.get(
    '/routines/:routineId/exercises/:id/alternatives',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'Get smart equipment and injury-safe swap alternatives',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = routineExerciseParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid parameters', parsed.error.issues));
      }

      const [target] = await db
        .select({ rx: routineExercises, ex: exercises })
        .from(routineExercises)
        .innerJoin(exercises, eq(routineExercises.exerciseId, exercises.id))
        .where(
          and(
            eq(routineExercises.id, parsed.data.id),
            eq(routineExercises.routineId, parsed.data.routineId),
            eq(routineExercises.userId, request.userId!),
          ),
        )
        .limit(1);

      if (!target) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Routine exercise not found', []));
      }

      const { gym, activeJoints } = await getUserActiveGymAndConstraints(request.userId!);
      const allExercises = await db
        .select()
        .from(exercises)
        .where(or(isNull(exercises.userId), eq(exercises.userId, request.userId!)));

      const eligible = allExercises.filter(
        (e) =>
          e.id !== target.ex.id &&
          isEquipmentAvailable(e.requiredEquipment, gym) &&
          isSafeFromInjuries(e.contraindicatedInjuries, activeJoints),
      );

      const perfectMatches = eligible.filter(
        (e) =>
          e.primaryMuscleGroup === target.ex.primaryMuscleGroup &&
          e.movementPattern === target.ex.movementPattern,
      );

      const muscleMatches = eligible.filter(
        (e) =>
          e.primaryMuscleGroup === target.ex.primaryMuscleGroup &&
          !perfectMatches.some((p) => p.id === e.id),
      );

      const alternatives = [...perfectMatches, ...muscleMatches]
        .slice(0, 3)
        .map((alt) => ({
          ...alt,
          similarityScore:
            alt.movementPattern === target.ex.movementPattern ? 96 : 86,
        }));

      return reply.status(200).send(
        ok(alternatives, {
          gymProfile: gym.name,
          activeConstraints: activeJoints,
        }),
      );
    },
  );

  app.post(
    '/routines/:routineId/exercises/:id/swap',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'Swap prescribed exercise with biomechanically matched alternative',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedParams = routineExerciseParamSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid parameters', parsedParams.error.issues));
      }

      const parsedBody = swapSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid swap payload', parsedBody.error.issues));
      }

      const [targetRx] = await db
        .select()
        .from(routineExercises)
        .where(
          and(
            eq(routineExercises.id, parsedParams.data.id),
            eq(routineExercises.routineId, parsedParams.data.routineId),
            eq(routineExercises.userId, request.userId!),
          ),
        )
        .limit(1);

      if (!targetRx) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Routine exercise not found', []));
      }

      const [newEx] = await db
        .select()
        .from(exercises)
        .where(eq(exercises.id, parsedBody.data.newExerciseId))
        .limit(1);

      if (!newEx) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Replacement exercise not found', []));
      }

      const [routine] = await db
        .select()
        .from(routines)
        .where(eq(routines.id, parsedParams.data.routineId))
        .limit(1);

      if (parsedBody.data.applyToProgram && routine) {
        const programRoutines = await db
          .select({ id: routines.id })
          .from(routines)
          .where(eq(routines.programId, routine.programId));
        const rIds = programRoutines.map((r) => r.id);

        if (rIds.length > 0) {
          await db
            .update(routineExercises)
            .set({
              exerciseId: newEx.id,
              cueNote: newEx.cueNote,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(routineExercises.userId, request.userId!),
                eq(routineExercises.exerciseId, targetRx.exerciseId),
              ),
            );
        }
      } else {
        await db
          .update(routineExercises)
          .set({
            exerciseId: newEx.id,
            cueNote: newEx.cueNote,
            updatedAt: new Date(),
          })
          .where(eq(routineExercises.id, targetRx.id));
      }

      const hydrated = routine ? await hydrateProgram(routine.programId) : null;
      return reply.status(200).send(ok(hydrated));
    },
  );

  app.post(
    '/routines/:routineId/exercises/:id/toggle',
    {
      schema: {
        tags: ['Workout Programs'],
        summary: 'Toggle completion state of a prescribed exercise and sync routine session',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = routineExerciseParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid parameters', parsed.error.issues));
      }

      const [rx] = await db
        .select()
        .from(routineExercises)
        .where(
          and(
            eq(routineExercises.id, parsed.data.id),
            eq(routineExercises.routineId, parsed.data.routineId),
            eq(routineExercises.userId, request.userId!),
          ),
        )
        .limit(1);

      if (!rx) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Routine exercise not found', []));
      }

      const nextCompleted = !rx.isCompleted;
      const defaultReps = parseUpperRepBound(rx.targetReps);

      await db
        .update(routineExercises)
        .set({
          isCompleted: nextCompleted,
          actualRepsAchieved: nextCompleted ? (rx.actualRepsAchieved ?? defaultReps) : null,
          actualWeightKg: nextCompleted ? (rx.actualWeightKg ?? rx.targetWeightKg) : null,
          updatedAt: new Date(),
        })
        .where(eq(routineExercises.id, rx.id));

      const siblingRows = await db
        .select({ rx: routineExercises, ex: exercises })
        .from(routineExercises)
        .innerJoin(exercises, eq(routineExercises.exerciseId, exercises.id))
        .where(eq(routineExercises.routineId, parsed.data.routineId));

      const allDone = siblingRows.length > 0 && siblingRows.every((s) => s.rx.isCompleted);

      const [routine] = await db
        .update(routines)
        .set({
          isCompleted: allDone,
          completedAt: allDone ? new Date() : null,
          updatedAt: new Date(),
        })
        .where(eq(routines.id, parsed.data.routineId))
        .returning();

      // If all exercises just finished, ensure a completed workout_session exists for analytics/calendar
      if (allDone && routine) {
        const [existingLog] = await db
          .select()
          .from(workoutSessions)
          .where(
            and(
              eq(workoutSessions.routineId, routine.id),
              eq(workoutSessions.userId, request.userId!),
              eq(workoutSessions.status, 'completed'),
            ),
          )
          .limit(1);

        if (!existingLog) {
          let totalVol = 0;
          let totalReps = 0;
          for (const item of siblingRows) {
            const reps = item.rx.actualRepsAchieved ?? parseUpperRepBound(item.rx.targetReps);
            const wt = item.rx.actualWeightKg ?? item.rx.targetWeightKg;
            totalVol += item.rx.targetSets * reps * wt;
            totalReps += item.rx.targetSets * reps;
          }

          const [newSession] = await db
            .insert(workoutSessions)
            .values({
              userId: request.userId!,
              programId: routine.programId,
              routineId: routine.id,
              splitName: routine.splitName,
              splitCategory: routine.splitCategory,
              status: 'completed',
              startedAt: new Date(),
              completedAt: new Date(),
              durationMinutes: routine.estimatedDurationMin,
              totalVolumeKg: Math.round(totalVol),
              totalReps,
              perceivedRpe: 8,
              jointSoreness: 'none',
            })
            .returning();

          const setsToInsert: Array<typeof sessionSets.$inferInsert> = [];
          for (const item of siblingRows) {
            const reps = item.rx.actualRepsAchieved ?? parseUpperRepBound(item.rx.targetReps);
            const wt = item.rx.actualWeightKg ?? item.rx.targetWeightKg;
            for (let s = 1; s <= item.rx.targetSets; s++) {
              setsToInsert.push({
                sessionId: newSession.id,
                routineExerciseId: item.rx.id,
                exerciseId: item.ex.id,
                exerciseName: item.ex.name,
                primaryMuscleGroup: item.ex.primaryMuscleGroup,
                setNumber: s,
                reps,
                weightKg: wt,
                rpe: item.rx.targetRpe,
                isCompleted: true,
              });
            }
          }
          if (setsToInsert.length > 0) {
            await db.insert(sessionSets).values(setsToInsert);
          }
        }
      }

      const hydrated = routine ? await hydrateProgram(routine.programId) : null;
      return reply.status(200).send(
        ok({
          exerciseCompleted: nextCompleted,
          sessionCompleted: allDone,
          program: hydrated,
        }),
      );
    },
  );
}
