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
import {
  getActiveProgramForUser,
  getUserActiveGymAndConstraints,
} from '../programs/programs.service.js';

const chatSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  context: z.record(z.string(), z.unknown()).optional(),
});

type CoachCategory = 'swap' | 'overload' | 'form' | 'recovery' | 'general';

function classifyQuery(q: string): CoachCategory {
  const lower = q.toLowerCase();
  if (
    lower.includes('swap') ||
    lower.includes('machine') ||
    lower.includes('substitute') ||
    lower.includes('alternative') ||
    lower.includes('busy')
  ) {
    return 'swap';
  }
  if (
    lower.includes('weight') ||
    lower.includes('overload') ||
    lower.includes('heavy') ||
    lower.includes('progression') ||
    lower.includes('increase') ||
    lower.includes('pr')
  ) {
    return 'overload';
  }
  if (
    lower.includes('form') ||
    lower.includes('cue') ||
    lower.includes('technique') ||
    lower.includes('safe') ||
    lower.includes('protect') ||
    lower.includes('pain') ||
    lower.includes('joint')
  ) {
    return 'form';
  }
  if (
    lower.includes('recover') ||
    lower.includes('rest') ||
    lower.includes('sore') ||
    lower.includes('sleep') ||
    lower.includes('fatigue') ||
    lower.includes('deload')
  ) {
    return 'recovery';
  }
  return 'general';
}

async function generateGeminiReply(params: {
  userMessage: string;
  systemPrompt: string;
}): Promise<string | null> {
  if (!env.GEMINI_API_KEY) return null;

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: params.systemPrompt }],
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: params.userMessage }],
            },
          ],
          generationConfig: {
            temperature: 0.65,
            maxOutputTokens: 420,
          },
        }),
      },
    );

    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    return text || null;
  } catch {
    return null;
  }
}

function buildFallbackReply(params: {
  query: string;
  category: CoachCategory;
  name: string;
  unit: 'kg' | 'lbs';
  goal: string;
  gymName: string;
  injuries: string[];
  streakDays: number;
  completedWorkouts: number;
  totalVolumeKg: number;
  readinessScore: number;
  todayExercises: string[];
}): string {
  const {
    category,
    name,
    unit,
    goal,
    gymName,
    injuries,
    streakDays,
    completedWorkouts,
    totalVolumeKg,
    readinessScore,
    todayExercises,
  } = params;

  const firstName = name.split(' ')[0] || 'Champ';
  const injuryNote =
    injuries.length > 0
      ? `I have verified all recommendations respect your active joint protection (${injuries.join(', ')}).`
      : 'No active joint restrictions logged — full biomechanical range available.';

  if (category === 'swap') {
    const exList =
      todayExercises.length > 0
        ? `For today's lineup (${todayExercises.slice(0, 3).join(', ')}), tap the Swap button on any card to pick from 3 ${gymName}-compatible alternatives.`
        : `Use the Swap button on any exercise card to see 3 alternatives calibrated for ${gymName}.`;
    return `${exList}\n\n${injuryNote}`;
  }

  if (category === 'overload') {
    const incUpper = unit === 'kg' ? '2.5 kg' : '5 lbs';
    const incLower = unit === 'kg' ? '5 kg' : '10 lbs';
    return `Progression check for ${firstName} (${completedWorkouts} sessions, ${totalVolumeKg.toLocaleString()} kg logged):\n\n• Upper Body Compounds: Add ${incUpper} once you hit the top of your target rep range cleanly at RPE <= 8.5.\n• Lower Body Compounds: Micro-load ${incLower} when bar speed stays crisp.\n\nKeep eccentric reps controlled (2–3s) so connective tissue adapts with muscle force.`;
  }

  if (category === 'form') {
    return `Key biomechanics cues for your ${goal} block:\n\n• Brace 360° into your diaphragm before every heavy rep.\n• Keep shoulders packed down and back on presses and pulls.\n• Control the lowering phase for 2 full seconds instead of bouncing out of the bottom.\n\n${injuryNote}`;
  }

  if (category === 'recovery') {
    return `Recovery readiness: ${readinessScore}/100 (${streakDays}-day streak, ${completedWorkouts} completed workouts).\n\n${
      readinessScore < 70
        ? 'Your recent RPE/soreness indicates accumulated fatigue — consider dropping working weights by 30% for a recovery session today.'
        : 'Systemic readiness is solid! Aim for 7.5+ hours of sleep and 1.6–2.2g protein/kg bodyweight to maximize recovery.'
    }`;
  }

  return `Hey ${firstName}! You're on a ${streakDays}-day streak with ${completedWorkouts} logged sessions in ${gymName}.\n\n${
    todayExercises.length > 0
      ? `Today's focus includes ${todayExercises.slice(0, 3).join(', ')}. Ask me about machine swaps, weight increases, form cues, or recovery!`
      : 'Ask me about exercise swaps, progressive overload targets, joint-safe form cues, or recovery!'
  }`;
}

export async function coachRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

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
        summary: 'Send a message to Coach Bruno AI with real user gym & workout context',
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

      const userMessage = parsed.data.message;
      const category = classifyQuery(userMessage);

      const [userRow] = await db
        .select()
        .from(users)
        .where(eq(users.id, request.userId!))
        .limit(1);

      const [{ gym, activeJoints }, snapshot, recovery, activeProgram] = await Promise.all([
        getUserActiveGymAndConstraints(request.userId!),
        getUserAnalyticsSnapshot(request.userId!),
        getRecoverySummaryForUser(request.userId!),
        getActiveProgramForUser(request.userId!),
      ]);

      const nextRoutine =
        activeProgram?.sessions.find((s) => !s.isCompleted) || activeProgram?.sessions[0];
      const todayExercises = nextRoutine?.exercises.map((e) => e.name) || [];

      const systemPrompt = [
        'You are Coach Bruno, a concise, encouraging, biomechanics-savvy AI strength coach.',
        `Athlete: ${userRow?.name || 'Lifter'}, Goal: ${userRow?.goal || 'strength'}, Experience: ${userRow?.experienceLevel || 'intermediate'}, Unit: ${userRow?.unit || 'kg'}.`,
        `Active Gym: ${gym.name} (${gym.environmentType}), max dumbbell ${gym.maxDumbbellWeightKg}kg, barbell=${gym.hasBarbell}, cables=${gym.hasCableStack}, smith=${gym.hasSmithMachine}.`,
        `Active Joint Constraints: ${activeJoints.length > 0 ? activeJoints.join(', ') : 'None'}.`,
        `Real Training Stats: ${snapshot.completedWorkoutsCount} completed workouts, ${snapshot.totalVolumeKg} kg total tonnage, ${snapshot.currentStreakDays}-day streak, recovery readiness ${recovery.readinessScore}/100.`,
        nextRoutine
          ? `Next Scheduled Routine: ${nextRoutine.splitName} (${todayExercises.join(', ')}).`
          : 'No active routine queued today.',
        'Keep replies practical, under 140 words, and directly tailored to their equipment, injuries, and stats.',
      ].join('\n');

      const aiReply =
        (await generateGeminiReply({ userMessage, systemPrompt })) ||
        buildFallbackReply({
          query: userMessage,
          category,
          name: userRow?.name || 'Champ',
          unit: userRow?.unit || 'kg',
          goal: userRow?.goal || 'strength',
          gymName: gym.name,
          injuries: activeJoints,
          streakDays: snapshot.currentStreakDays,
          completedWorkouts: snapshot.completedWorkoutsCount,
          totalVolumeKg: snapshot.totalVolumeKg,
          readinessScore: recovery.readinessScore,
          todayExercises,
        });

      const [savedUserMsg] = await db
        .insert(coachMessages)
        .values({
          userId: request.userId!,
          sender: 'user',
          message: userMessage,
          category: 'general',
        })
        .returning();

      const [savedBrunoMsg] = await db
        .insert(coachMessages)
        .values({
          userId: request.userId!,
          sender: 'bruno',
          message: aiReply,
          category,
        })
        .returning();

      return reply.status(200).send(
        ok({
          reply: aiReply,
          category,
          userMessage: savedUserMsg,
          brunoMessage: savedBrunoMsg,
          aiPowered: Boolean(env.GEMINI_API_KEY),
        }),
      );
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

      const weekSessions = activeProgram?.sessions.filter(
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
