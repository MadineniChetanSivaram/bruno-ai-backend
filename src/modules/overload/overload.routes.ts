import { and, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import {
  exercises,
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

const rxParamSchema = z.object({ routineExerciseId: z.string().uuid() });
const routineParamSchema = z.object({ routineId: z.string().uuid() });

async function computeRecommendation(userId: string, routineExerciseId: string) {
  const [row] = await db
    .select({ rx: routineExercises, ex: exercises })
    .from(routineExercises)
    .innerJoin(exercises, eq(routineExercises.exerciseId, exercises.id))
    .where(
      and(
        eq(routineExercises.id, routineExerciseId),
        eq(routineExercises.userId, userId),
      ),
    )
    .limit(1);

  if (!row) return null;

  const recentSets = await db
    .select({ set: sessionSets, session: workoutSessions })
    .from(sessionSets)
    .innerJoin(workoutSessions, eq(sessionSets.sessionId, workoutSessions.id))
    .where(
      and(
        eq(workoutSessions.userId, userId),
        eq(sessionSets.exerciseId, row.ex.id),
      ),
    )
    .orderBy(desc(sessionSets.completedAt))
    .limit(6);

  const upperRep = parseUpperRepBound(row.rx.targetReps);
  const bump =
    row.ex.primaryMuscleGroup === 'quads' || row.ex.primaryMuscleGroup === 'hamstrings'
      ? 5
      : 2.5;

  if (recentSets.length === 0) {
    return {
      routineExerciseId: row.rx.id,
      exerciseName: row.ex.name,
      currentWeightKg: row.rx.targetWeightKg,
      recommendedWeightKg: row.rx.targetWeightKg,
      recommendedReps: row.rx.targetReps,
      recommendedRpe: row.rx.targetRpe,
      action: 'maintain' as const,
      reason: 'Complete your first logged sets to unlock automated progression.',
    };
  }

  const avgReps =
    recentSets.reduce((sum, r) => sum + r.set.reps, 0) / recentSets.length;
  const avgRpe =
    recentSets.reduce((sum, r) => sum + (r.set.rpe ?? 8), 0) / recentSets.length;
  const maxWeight = Math.max(...recentSets.map((r) => r.set.weightKg));

  if (avgReps >= upperRep && avgRpe <= 8.5) {
    const nextWeight = roundToPlateIncrement(maxWeight + bump);
    return {
      routineExerciseId: row.rx.id,
      exerciseName: row.ex.name,
      currentWeightKg: row.rx.targetWeightKg,
      recommendedWeightKg: nextWeight,
      recommendedReps: row.rx.targetReps,
      recommendedRpe: row.rx.targetRpe,
      action: 'increase_load' as const,
      reason: `Hit ${avgReps.toFixed(1)} avg reps at RPE ${avgRpe.toFixed(1)}. Progress by +${bump} kg.`,
    };
  }

  return {
    routineExerciseId: row.rx.id,
    exerciseName: row.ex.name,
    currentWeightKg: row.rx.targetWeightKg,
    recommendedWeightKg: row.rx.targetWeightKg,
    recommendedReps: row.rx.targetReps,
    recommendedRpe: row.rx.targetRpe,
    action: 'build_reps' as const,
    reason: `Build toward ${upperRep} clean reps across all working sets before adding weight.`,
  };
}

export async function getRecoverySummaryForUser(userId: string) {
  const recentSessions = await db
    .select()
    .from(workoutSessions)
    .where(
      and(
        eq(workoutSessions.userId, userId),
        eq(workoutSessions.status, 'completed'),
      ),
    )
    .orderBy(desc(workoutSessions.completedAt))
    .limit(6);

  if (recentSessions.length === 0) {
    return {
      readinessScore: 100,
      averageRpe: 0,
      jointSorenessRisk: 'low' as const,
      isDeloadNeeded: false,
      recommendation: 'Fully recovered and ready for progressive overload.',
    };
  }

  const rpeValues = recentSessions
    .map((s) => s.perceivedRpe)
    .filter((v): v is number => v !== null && v !== undefined);
  const averageRpe =
    rpeValues.length > 0
      ? Number((rpeValues.reduce((a, b) => a + b, 0) / rpeValues.length).toFixed(1))
      : 7.5;

  const hasSevere = recentSessions.some((s) => s.jointSoreness === 'severe');
  const moderateCount = recentSessions.filter((s) => s.jointSoreness === 'moderate').length;
  const isDeloadNeeded = hasSevere || (averageRpe >= 9.2 && recentSessions.length >= 3);

  let readinessScore = 95 - Math.max(0, (averageRpe - 7) * 8);
  if (hasSevere) readinessScore -= 25;
  else if (moderateCount >= 2) readinessScore -= 12;
  readinessScore = Math.max(35, Math.min(100, Math.round(readinessScore)));

  const jointSorenessRisk = hasSevere
    ? ('high' as const)
    : moderateCount >= 2
      ? ('moderate' as const)
      : ('low' as const);

  return {
    readinessScore,
    averageRpe,
    jointSorenessRisk,
    isDeloadNeeded,
    recommendation: isDeloadNeeded
      ? 'Systemic fatigue or joint stress detected — Bruno recommends a 30% deload week.'
      : 'Recovery readiness is strong. Stick to your prescribed progression targets.',
  };
}

export async function overloadRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get(
    '/overload/recommendations/:routineExerciseId',
    {
      schema: {
        tags: ['Progressive Overload & Recovery'],
        summary: 'Get progressive overload recommendation for a prescribed exercise',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = rxParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid routineExerciseId', parsed.error.issues));
      }

      const rec = await computeRecommendation(
        request.userId!,
        parsed.data.routineExerciseId,
      );
      if (!rec) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Routine exercise not found', []));
      }

      return reply.status(200).send(ok(rec));
    },
  );

  app.get(
    '/overload/routines/:routineId',
    {
      schema: {
        tags: ['Progressive Overload & Recovery'],
        summary: 'Get overload recommendations for every exercise in a routine',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = routineParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid routineId', parsed.error.issues));
      }

      const rxList = await db
        .select()
        .from(routineExercises)
        .where(
          and(
            eq(routineExercises.routineId, parsed.data.routineId),
            eq(routineExercises.userId, request.userId!),
          ),
        );

      const recs = [];
      for (const rx of rxList) {
        const rec = await computeRecommendation(request.userId!, rx.id);
        if (rec) recs.push(rec);
      }

      return reply.status(200).send(ok(recs));
    },
  );

  app.post(
    '/overload/apply/:routineExerciseId',
    {
      schema: {
        tags: ['Progressive Overload & Recovery'],
        summary: 'Apply overload recommendation to a routine exercise',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = rxParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid routineExerciseId', parsed.error.issues));
      }

      const rec = await computeRecommendation(
        request.userId!,
        parsed.data.routineExerciseId,
      );
      if (!rec) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Routine exercise not found', []));
      }

      const [updated] = await db
        .update(routineExercises)
        .set({ targetWeightKg: rec.recommendedWeightKg, updatedAt: new Date() })
        .where(eq(routineExercises.id, rec.routineExerciseId))
        .returning();

      return reply.status(200).send(ok({ applied: rec, exercise: updated }));
    },
  );

  app.get(
    '/recovery/status',
    {
      schema: {
        tags: ['Progressive Overload & Recovery'],
        summary: 'Get systemic fatigue and joint recovery status',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const summary = await getRecoverySummaryForUser(request.userId!);
      return reply.status(200).send(ok(summary));
    },
  );

  app.post(
    '/recovery/deload/routine/:routineId',
    {
      schema: {
        tags: ['Progressive Overload & Recovery'],
        summary: 'Apply 30% deload intensity adjustment to a routine',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = routineParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid routineId', parsed.error.issues));
      }

      const [routine] = await db
        .select()
        .from(routines)
        .where(
          and(
            eq(routines.id, parsed.data.routineId),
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
        .select()
        .from(routineExercises)
        .where(eq(routineExercises.routineId, routine.id));

      for (const rx of rxRows) {
        await db
          .update(routineExercises)
          .set({
            targetWeightKg: roundToPlateIncrement(rx.targetWeightKg * 0.7),
            targetSets: Math.max(2, rx.targetSets - 1),
            targetRpe: 6.5,
            updatedAt: new Date(),
          })
          .where(eq(routineExercises.id, rx.id));
      }

      return reply.status(200).send(ok({ deloaded: true, routineId: routine.id }));
    },
  );
}
