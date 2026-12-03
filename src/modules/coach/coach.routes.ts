import { and, asc, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { db } from '../../db/connection.js';
import { coachMessages, users, workoutSessions } from '../../db/schema.js';
import { authGuard } from '../../middleware/authGuard.js';
import { fail, ok } from '../../utils/response.js';
import { getUserAnalyticsSnapshot } from '../analytics/analytics.routes.js';
import { getRecoverySummaryForUser } from '../overload/overload.routes.js';
import { getActiveProgramForUser } from '../programs/programs.service.js';
import { COACH_MODEL, runCoachChatTurn } from './coach.service.js';

const chatSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  context: z.record(z.string(), z.unknown()).optional(),
});

export async function coachRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get(
    '/coach/status',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Check whether live Gemini LLM AI coaching is active',
        security: [{ bearerAuth: [] }],
      },
    },
    async (_request, reply) => {
      const configured = Boolean(env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim().length > 0);
      return reply.status(200).send(
        ok({
          aiConfigured: configured,
          model: configured ? COACH_MODEL : 'rule-engine',
        }),
      );
    },
  );

  app.get(
    '/coach/history',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Get persisted Bruno AI coach conversation history',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const history = await db
        .select()
        .from(coachMessages)
        .where(eq(coachMessages.userId, request.userId!))
        .orderBy(asc(coachMessages.createdAt))
        .limit(100);

      return reply.status(200).send(ok(history));
    },
  );

  app.delete(
    '/coach/history',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Clear Bruno AI coach conversation history',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      await db
        .delete(coachMessages)
        .where(eq(coachMessages.userId, request.userId!));

      return reply.status(200).send(ok({ cleared: true }));
    },
  );

  app.post(
    '/coach/chat',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Chat with Coach Bruno AI (Gemini 3.8 Flash + live workout tools)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = chatSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid message payload', parsed.error.issues));
      }

      const result = await runCoachChatTurn({
        userId: request.userId!,
        userMessage: parsed.data.message,
        context: parsed.data.context,
      });

      return reply.status(200).send(ok(result));
    },
  );

  app.get(
    '/coach/briefing',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Get pre-session AI briefing for today',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const [activeProgram, recovery, snapshot] = await Promise.all([
        getActiveProgramForUser(request.userId!),
        getRecoverySummaryForUser(request.userId!),
        getUserAnalyticsSnapshot(request.userId!),
      ]);

      const nextRoutine =
        activeProgram?.sessions.find((s) => !s.isCompleted) ||
        activeProgram?.sessions[0] ||
        null;

      return reply.status(200).send(
        ok({
          nextRoutine,
          readinessScore: recovery.readinessScore,
          isDeloadNeeded: recovery.isDeloadNeeded,
          currentStreakDays: snapshot.currentStreakDays,
          tip: recovery.recommendation,
        }),
      );
    },
  );

  app.get(
    '/coach/weekly-review',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Get real weekly volume breakdown, adherence score, and Bruno verdict',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const [snapshot, recovery, activeProgram, userRow] = await Promise.all([
        getUserAnalyticsSnapshot(request.userId!),
        getRecoverySummaryForUser(request.userId!),
        getActiveProgramForUser(request.userId!),
        db
          .select()
          .from(users)
          .where(eq(users.id, request.userId!))
          .limit(1),
      ]);

      const targetDays = userRow[0]?.daysPerWeek ?? 4;
      const consistencyScore = Math.min(
        100,
        Math.round((snapshot.thisWeekWorkoutsCount / Math.max(1, targetDays)) * 100),
      );

      const volumeByMuscle: Record<string, number> = {
        chest: 0,
        back: 0,
        quads: 0,
        hamstrings: 0,
        shoulders: 0,
        biceps: 0,
        triceps: 0,
        calves: 0,
        core: 0,
      };

      const weekSessions =
        activeProgram?.sessions.filter(
          (s) => s.weekNumber === (activeProgram.currentWeek || 1) && s.isCompleted,
        ) || [];

      for (const s of weekSessions) {
        for (const ex of s.exercises) {
          const reps = ex.actualRepsAchieved || 8;
          const wt = ex.actualWeightKg || ex.targetWeightKg;
          const vol = ex.targetSets * reps * wt;
          volumeByMuscle[ex.primaryMuscle] =
            (volumeByMuscle[ex.primaryMuscle] || 0) + Math.round(vol);
        }
      }

      let brunoVerdict =
        'Log your first session this week so Bruno can calibrate your progressive overload trajectory.';
      if (recovery.isDeloadNeeded) {
        brunoVerdict =
          'Systemic fatigue or joint soreness detected — Bruno recommends dropping loads by 30% for recovery.';
      } else if (consistencyScore >= 100) {
        brunoVerdict =
          'Flawless weekly execution! Every target session hit — progression unlocked for next week.';
      } else if (snapshot.thisWeekWorkoutsCount > 0) {
        brunoVerdict = `Solid momentum (${snapshot.thisWeekWorkoutsCount}/${targetDays} workouts completed). Stay locked in to complete this week's block.`;
      }

      return reply.status(200).send(
        ok({
          weekNumber: activeProgram?.currentWeek ?? 1,
          totalTonnageMovedKg: snapshot.thisWeekVolumeKg,
          volumeByMuscle,
          brunoVerdict,
          consistencyScore,
          isDeloadTriggered: recovery.isDeloadNeeded,
        }),
      );
    },
  );

  app.get(
    '/coach/mascot-state',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Compute Bruno mascot visual state from real adherence and recovery',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const [recent, recovery] = await Promise.all([
        db
          .select()
          .from(workoutSessions)
          .where(
            and(
              eq(workoutSessions.userId, request.userId!),
              eq(workoutSessions.status, 'completed'),
            ),
          )
          .orderBy(desc(workoutSessions.completedAt))
          .limit(1),
        getRecoverySummaryForUser(request.userId!),
      ]);

      let mascotState:
        | 'studying_journal'
        | 'approving_nod'
        | 'chalking_up'
        | 'waiting_watch'
        | 'proud_coach' = 'studying_journal';

      if (recent.length > 0) {
        const lastCompleted = recent[0].completedAt || recent[0].startedAt;
        const hoursSince = (Date.now() - lastCompleted.getTime()) / (1000 * 60 * 60);
        if (hoursSince <= 6) {
          mascotState = 'proud_coach';
        } else if (hoursSince >= 72) {
          mascotState = 'waiting_watch';
        } else if (recovery.readinessScore >= 80) {
          mascotState = 'approving_nod';
        }
      }

      return reply.status(200).send(ok({ mascotState, readinessScore: recovery.readinessScore }));
    },
  );
}
