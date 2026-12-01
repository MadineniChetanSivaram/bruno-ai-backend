import { and, asc, desc, eq, gte, lte } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { db } from '../../db/connection.js';
import {
  routines,
  sessionSets,
  users,
  workoutSessions,
} from '../../db/schema.js';
import { authGuard } from '../../middleware/authGuard.js';
import { ok } from '../../utils/response.js';
import { getRecoverySummaryForUser } from '../overload/overload.routes.js';
import { getActiveProgramForUser } from '../programs/programs.service.js';

function toDateKey(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function computeStreakDays(completedDates: Date[]): number {
  if (completedDates.length === 0) return 0;
  const uniqueKeys = new Set(completedDates.map((d) => toDateKey(d)));
  const cursor = new Date();
  let streak = 0;

  // Allow streak to start from today OR yesterday if user hasn't trained yet today
  if (!uniqueKeys.has(toDateKey(cursor))) {
    cursor.setDate(cursor.getDate() - 1);
  }

  while (uniqueKeys.has(toDateKey(cursor))) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

export async function getUserAnalyticsSnapshot(userId: string) {
  const sessions = await db
    .select()
    .from(workoutSessions)
    .where(
      and(
        eq(workoutSessions.userId, userId),
        eq(workoutSessions.status, 'completed'),
      ),
    )
    .orderBy(desc(workoutSessions.completedAt));

  const totalVolumeKg = Math.round(
    sessions.reduce((sum, s) => sum + (s.totalVolumeKg || 0), 0),
  );
  const completedWorkoutsCount = sessions.length;
  const totalReps = sessions.reduce((sum, s) => sum + (s.totalReps || 0), 0);
  const completedDates = sessions
    .map((s) => s.completedAt || s.startedAt)
    .filter(Boolean);
  const currentStreakDays = computeStreakDays(completedDates);

  const now = new Date();
  const dayOfWeek = (now.getDay() + 6) % 7; // Mon=0..Sun=6
  const weekStart = new Date(now);
  weekStart.setDate(now.getDate() - dayOfWeek);
  weekStart.setHours(0, 0, 0, 0);

  const thisWeekSessions = sessions.filter(
    (s) => (s.completedAt || s.startedAt) >= weekStart,
  );

  return {
    totalVolumeKg,
    completedWorkoutsCount,
    totalReps,
    currentStreakDays,
    thisWeekWorkoutsCount: thisWeekSessions.length,
    thisWeekVolumeKg: Math.round(
      thisWeekSessions.reduce((sum, s) => sum + (s.totalVolumeKg || 0), 0),
    ),
    recentSessions: sessions.slice(0, 10),
    allCompletedSessions: sessions,
  };
}

export async function analyticsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get(
    '/analytics/overview',
    {
      schema: {
        tags: ['Lifter Analytics'],
        summary: 'Get real lifter overview stats (volume, completed workouts, streak)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const [snapshot, activeProgram, recovery] = await Promise.all([
        getUserAnalyticsSnapshot(request.userId!),
        getActiveProgramForUser(request.userId!),
        getRecoverySummaryForUser(request.userId!),
      ]);

      return reply.status(200).send(
        ok({
          totalVolumeKg: snapshot.totalVolumeKg,
          completedWorkoutsCount: snapshot.completedWorkoutsCount,
          totalReps: snapshot.totalReps,
          currentStreakDays: snapshot.currentStreakDays,
          thisWeekWorkoutsCount: snapshot.thisWeekWorkoutsCount,
          thisWeekVolumeKg: snapshot.thisWeekVolumeKg,
          activeProgramId: activeProgram?.id ?? null,
          activeProgramName: activeProgram?.name ?? null,
          readinessScore: recovery.readinessScore,
          recentSessions: snapshot.recentSessions,
        }),
      );
    },
  );

  app.get(
    '/analytics/volume-by-muscle',
    {
      schema: {
        tags: ['Lifter Analytics'],
        summary: 'Get volume and sets grouped by primary muscle group',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { from, to } = request.query as { from?: string; to?: string };

      const conditions = [
        eq(workoutSessions.userId, request.userId!),
        eq(workoutSessions.status, 'completed'),
      ];
      if (from) conditions.push(gte(workoutSessions.completedAt, new Date(from)));
      if (to) conditions.push(lte(workoutSessions.completedAt, new Date(to)));

      const rows = await db
        .select({ set: sessionSets, session: workoutSessions })
        .from(sessionSets)
        .innerJoin(workoutSessions, eq(sessionSets.sessionId, workoutSessions.id))
        .where(and(...conditions));

      const byMuscle: Record<
        string,
        { volumeKg: number; sets: number; reps: number; exercises: string[] }
      > = {};

      for (const { set } of rows) {
        const m = set.primaryMuscleGroup || 'other';
        if (!byMuscle[m]) {
          byMuscle[m] = { volumeKg: 0, sets: 0, reps: 0, exercises: [] };
        }
        if (set.isCompleted) {
          byMuscle[m].volumeKg += Math.round(set.reps * set.weightKg);
          byMuscle[m].sets += 1;
          byMuscle[m].reps += set.reps;
          if (!byMuscle[m].exercises.includes(set.exerciseName)) {
            byMuscle[m].exercises.push(set.exerciseName);
          }
        }
      }

      return reply.status(200).send(ok(byMuscle));
    },
  );

  app.get(
    '/analytics/consistency',
    {
      schema: {
        tags: ['Lifter Analytics'],
        summary: 'Get date-indexed workout history and consistency map',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const sessions = await db
        .select()
        .from(workoutSessions)
        .where(
          and(
            eq(workoutSessions.userId, request.userId!),
            eq(workoutSessions.status, 'completed'),
          ),
        )
        .orderBy(asc(workoutSessions.completedAt));

      const sets = await db
        .select({ set: sessionSets, session: workoutSessions })
        .from(sessionSets)
        .innerJoin(workoutSessions, eq(sessionSets.sessionId, workoutSessions.id))
        .where(
          and(
            eq(workoutSessions.userId, request.userId!),
            eq(workoutSessions.status, 'completed'),
          ),
        );

      const setsBySession = new Map<string, typeof sets>();
      for (const item of sets) {
        const list = setsBySession.get(item.session.id) || [];
        list.push(item);
        setsBySession.set(item.session.id, list);
      }

      const dayMap: Record<
        string,
        {
          date: string;
          workoutsCount: number;
          totalVolumeKg: number;
          totalSets: number;
          splitName: string;
          splitCategory: string;
          muscles: string[];
          exercises: string[];
        }
      > = {};

      for (const s of sessions) {
        const dt = s.completedAt || s.startedAt;
        const key = toDateKey(dt);
        const sSets = setsBySession.get(s.id) || [];
        const muscles = Array.from(
          new Set(sSets.map((item) => item.set.primaryMuscleGroup)),
        );
        const exNames = Array.from(
          new Set(sSets.map((item) => item.set.exerciseName)),
        );

        if (!dayMap[key]) {
          dayMap[key] = {
            date: key,
            workoutsCount: 1,
            totalVolumeKg: Math.round(s.totalVolumeKg || 0),
            totalSets: sSets.length,
            splitName: s.splitName,
            splitCategory: s.splitCategory,
            muscles,
            exercises: exNames,
          };
        } else {
          dayMap[key].workoutsCount += 1;
          dayMap[key].totalVolumeKg += Math.round(s.totalVolumeKg || 0);
          dayMap[key].totalSets += sSets.length;
          dayMap[key].muscles = Array.from(new Set([...dayMap[key].muscles, ...muscles]));
          dayMap[key].exercises = Array.from(new Set([...dayMap[key].exercises, ...exNames]));
        }
      }

      return reply.status(200).send(ok(dayMap));
    },
  );

  app.get(
    '/analytics/progress',
    {
      schema: {
        tags: ['Lifter Analytics'],
        summary: 'Get weekly progression timeline and unified dashboard metrics',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const [snapshot, recovery, setsRows, userRow] = await Promise.all([
        getUserAnalyticsSnapshot(request.userId!),
        getRecoverySummaryForUser(request.userId!),
        db
          .select({ set: sessionSets, session: workoutSessions })
          .from(sessionSets)
          .innerJoin(workoutSessions, eq(sessionSets.sessionId, workoutSessions.id))
          .where(
            and(
              eq(workoutSessions.userId, request.userId!),
              eq(workoutSessions.status, 'completed'),
            ),
          )
          .orderBy(asc(sessionSets.completedAt)),
        db
          .select()
          .from(users)
          .where(eq(users.id, request.userId!))
          .limit(1),
      ]);

      // Build real last 8 calendar weeks ending this week
      const now = new Date();
      const dow = (now.getDay() + 6) % 7;
      const currentWeekMonday = new Date(now);
      currentWeekMonday.setDate(now.getDate() - dow);
      currentWeekMonday.setHours(0, 0, 0, 0);

      const weeks = [];
      for (let i = 7; i >= 0; i--) {
        const wStart = new Date(currentWeekMonday);
        wStart.setDate(currentWeekMonday.getDate() - i * 7);
        const wEnd = new Date(wStart);
        wEnd.setDate(wStart.getDate() + 6);
        wEnd.setHours(23, 59, 59, 999);

        const weekSessions = snapshot.allCompletedSessions.filter((s) => {
          const d = s.completedAt || s.startedAt;
          return d >= wStart && d <= wEnd;
        });

        const weekSets = setsRows.filter(({ session }) => {
          const d = session.completedAt || session.startedAt;
          return d >= wStart && d <= wEnd;
        });

        const fmt = (d: Date) =>
          d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

        weeks.push({
          id: 8 - i,
          weekStart: wStart.toISOString(),
          weekEnd: wEnd.toISOString(),
          label: `${fmt(wStart)} - ${fmt(wEnd)}`,
          volume: Math.round(
            weekSessions.reduce((sum, s) => sum + (s.totalVolumeKg || 0), 0),
          ),
          sets: weekSets.length,
          workouts: weekSessions.length,
          isCurrent: i === 0,
        });
      }

      const muscleTotals: Record<string, number> = {};
      for (const { set } of setsRows) {
        const m = set.primaryMuscleGroup || 'other';
        muscleTotals[m] = (muscleTotals[m] || 0) + Math.round(set.reps * set.weightKg);
      }

      return reply.status(200).send(
        ok({
          totalVolumeKg: snapshot.totalVolumeKg,
          completedWorkoutsCount: snapshot.completedWorkoutsCount,
          currentStreakDays: snapshot.currentStreakDays,
          totalSetsLogged: setsRows.length,
          daysPerWeekTarget: userRow[0]?.daysPerWeek ?? 4,
          recovery,
          weeks,
          muscleTotals,
        }),
      );
    },
  );

  app.get(
    '/analytics/estimated-1rm/:exerciseId',
    {
      schema: {
        tags: ['Lifter Analytics'],
        summary: 'Get estimated 1RM progression series for an exercise',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { exerciseId } = request.params as { exerciseId: string };
      const rows = await db
        .select({ set: sessionSets, session: workoutSessions })
        .from(sessionSets)
        .innerJoin(workoutSessions, eq(sessionSets.sessionId, workoutSessions.id))
        .where(
          and(
            eq(workoutSessions.userId, request.userId!),
            eq(sessionSets.exerciseId, exerciseId),
            eq(workoutSessions.status, 'completed'),
          ),
        )
        .orderBy(asc(sessionSets.completedAt));

      const series = rows.map(({ set, session }) => {
        const est1Rm = Math.round(set.weightKg * (1 + set.reps / 30));
        return {
          date: (session.completedAt || set.completedAt).toISOString(),
          weightKg: set.weightKg,
          reps: set.reps,
          estimated1RmKg: est1Rm,
        };
      });

      const best1RmKg =
        series.length > 0 ? Math.max(...series.map((s) => s.estimated1RmKg)) : 0;

      return reply.status(200).send(ok({ exerciseId, best1RmKg, series }));
    },
  );

  app.get(
    '/analytics/badges',
    {
      schema: {
        tags: ['Lifter Analytics'],
        summary: 'Compute athlete milestone badges strictly from real logged DB totals',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const snapshot = await getUserAnalyticsSnapshot(request.userId!);
      const setsRows = await db
        .select({ id: sessionSets.id })
        .from(sessionSets)
        .innerJoin(workoutSessions, eq(sessionSets.sessionId, workoutSessions.id))
        .where(
          and(
            eq(workoutSessions.userId, request.userId!),
            eq(workoutSessions.status, 'completed'),
          ),
        );

      const completedRoutines = await db
        .select({ id: routines.id })
        .from(routines)
        .where(
          and(eq(routines.userId, request.userId!), eq(routines.isCompleted, true)),
        );

      return reply.status(200).send(
        ok({
          totalVolumeKg: snapshot.totalVolumeKg,
          completedWorkoutsCount: snapshot.completedWorkoutsCount,
          currentStreakDays: snapshot.currentStreakDays,
          completedExercisesCount: setsRows.length,
          completedRoutinesCount: completedRoutines.length,
        }),
      );
    },
  );
}
