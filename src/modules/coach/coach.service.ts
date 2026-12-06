import { GoogleGenAI, type GoogleGenAIInteraction } from '@google/genai';
import { and, asc, desc, eq, ilike, isNull, or } from 'drizzle-orm';
import { env } from '../../config/env.js';
import { db, pool } from '../../db/connection.js';
import {
  bmiLogs,
  coachMessages,
  constraints,
  exercises,
  routineExercises,
  routines,
  sessionSets,
  users,
  workoutSessions,
} from '../../db/schema.js';
import {
  calculateStartingWeight,
  isEquipmentAvailable,
  isSafeFromInjuries,
  parseUpperRepBound,
  roundToPlateIncrement,
} from '../../services/biomechanics.js';
import { computeStreakDays } from '../analytics/analytics.routes.js';
import {
  getActiveProgramForUser,
  getUserActiveGymAndConstraints,
  hydrateProgram,
  type ProgramHydrated,
} from '../programs/programs.service.js';

export type CoachCategory = 'swap' | 'overload' | 'form' | 'recovery' | 'general';

export const COACH_MODEL = 'gemini-3.5-flash-lite';
const COACH_GENERATION_CONFIG = {
  thinking_level: 'minimal' as const,
  max_output_tokens: 220,
};
const COACH_CALL_TIMEOUT_MS = 20_000;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function classifyQuery(q: string): CoachCategory {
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
    /\bpr(s)?\b/.test(lower)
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

const VALID_JOINTS = new Set([
  'lower_back',
  'shoulder',
  'knee',
  'elbow',
  'wrist',
  'hip',
  'neck',
  'ankle',
  'rotator_cuff',
  'hamstring',
]);

const COACH_TOOLS = [
  {
    type: 'function' as const,
    name: 'get_swap_alternatives',
    description:
      'Find up to 3 biomechanically matched, equipment-compatible, injury-safe exercise alternatives for a prescribed exercise in the user active workout routine.',
    parameters: {
      type: 'object',
      properties: {
        exerciseName: {
          type: 'string',
          description: 'Name (or partial name) of the exercise to replace.',
        },
      },
      required: ['exerciseName'],
    },
  },
  {
    type: 'function' as const,
    name: 'swap_routine_exercise',
    description:
      'Replace an exercise in the user workout routine with an injury-safe, gym-compatible alternative when the user asks to swap or replace an exercise.',
    parameters: {
      type: 'object',
      properties: {
        currentExerciseName: {
          type: 'string',
          description: 'Current exercise name in the routine to replace.',
        },
        newExerciseName: {
          type: 'string',
          description:
            'Optional desired replacement exercise name or keyword (e.g. "dumbbell press"). If omitted, picks the best safe match.',
        },
        applyToProgram: {
          type: 'boolean',
          description: 'Apply swap across the full program block (default true).',
        },
      },
      required: ['currentExerciseName'],
    },
  },
  {
    type: 'function' as const,
    name: 'add_exercise_to_routine',
    description:
      'Add an exercise from the catalog to the user active or next workout routine when asked to add an exercise.',
    parameters: {
      type: 'object',
      properties: {
        exerciseQuery: {
          type: 'string',
          description: 'Name or keyword of the exercise to add (e.g. "face pull", "cable fly").',
        },
        targetSets: {
          type: 'integer',
          description: 'Number of sets (default 3).',
        },
        targetReps: {
          type: 'string',
          description: 'Rep range string (e.g. "10 - 12").',
        },
      },
      required: ['exerciseQuery'],
    },
  },
  {
    type: 'function' as const,
    name: 'get_overload_recommendations',
    description:
      'Inspect recent logged sets and prescribe exact next-session weight/rep targets for the current routine.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    type: 'function' as const,
    name: 'update_joint_constraint',
    description:
      'Add or remove a joint protection rule when the user reports joint pain or recovery.',
    parameters: {
      type: 'object',
      properties: {
        jointArea: {
          type: 'string',
          enum: Array.from(VALID_JOINTS),
          description: 'Joint area to protect or clear.',
        },
        action: {
          type: 'string',
          enum: ['add', 'remove'],
          description: 'Whether to add or remove protection.',
        },
      },
      required: ['jointArea', 'action'],
    },
  },
];

interface CoachExecutionContext {
  userId: string;
  activeSessionId?: string | null;
  activeProgram: ProgramHydrated | null;
  activeProgramLoaded: boolean;
  targetRoutineId: string | null;
  actionsTaken: string[];
  programMutated: boolean;
}

async function executeCoachTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: CoachExecutionContext,
): Promise<Record<string, unknown>> {
  const { gym, activeJoints } = await getUserActiveGymAndConstraints(ctx.userId);

  const resolveRoutine = async () => {
    if (!ctx.activeProgramLoaded) {
      ctx.activeProgram = await getActiveProgramForUser(ctx.userId);
      ctx.activeProgramLoaded = true;
    }
    if (!ctx.activeProgram) return null;
    if (ctx.targetRoutineId) {
      const explicit = ctx.activeProgram.sessions.find((s) => s.id === ctx.targetRoutineId);
      if (explicit) return explicit;
    }
    return (
      ctx.activeProgram.sessions.find((s) => !s.isCompleted) ||
      ctx.activeProgram.sessions[0] ||
      null
    );
  };

  if (toolName === 'get_swap_alternatives') {
    const query = String(args.exerciseName || '').toLowerCase().trim();
    const routine = await resolveRoutine();
    if (!routine) return { error: 'No active workout routine found.' };

    const target =
      routine.exercises.find((e) => e.name.toLowerCase().includes(query)) ||
      routine.exercises[0];
    if (!target) return { error: 'No matching exercise found in the current routine.' };

    const allEx = await db
      .select()
      .from(exercises)
      .where(or(isNull(exercises.userId), eq(exercises.userId, ctx.userId)));

    const eligible = allEx.filter(
      (e) =>
        e.id !== target.exerciseId &&
        isEquipmentAvailable(e.requiredEquipment, gym) &&
        isSafeFromInjuries(e.contraindicatedInjuries, activeJoints),
    );

    const exact = eligible.filter(
      (e) =>
        e.primaryMuscleGroup === target.primaryMuscle &&
        e.movementPattern === target.movementPattern,
    );
    const muscle = eligible.filter(
      (e) =>
        e.primaryMuscleGroup === target.primaryMuscle &&
        !exact.some((x) => x.id === e.id),
    );
    const alts = [...exact, ...muscle].slice(0, 3);

    return {
      replacing: target.name,
      gymProfile: gym.name,
      activeJointProtection: activeJoints,
      alternatives: alts.map((a) => ({
        id: a.id,
        name: a.name,
        equipment: a.requiredEquipment,
        primaryMuscle: a.primaryMuscleGroup,
      })),
    };
  }

  if (toolName === 'swap_routine_exercise') {
    const currQuery = String(args.currentExerciseName || '').toLowerCase().trim();
    const newQuery = String(args.newExerciseName || '').toLowerCase().trim();
    const applyToProgram = args.applyToProgram !== false;

    const routine = await resolveRoutine();
    if (!routine) return { error: 'No active routine found to swap.' };

    const target = routine.exercises.find(
      (e) => e.name.toLowerCase().includes(currQuery) || currQuery.includes(e.name.toLowerCase()),
    );
    if (!target) {
      return {
        error: `Could not find "${args.currentExerciseName}" in ${routine.splitName}. Exercises in routine: ${routine.exercises.map((e) => e.name).join(', ')}`,
      };
    }

    const allEx = await db
      .select()
      .from(exercises)
      .where(or(isNull(exercises.userId), eq(exercises.userId, ctx.userId)));

    const eligible = allEx.filter(
      (e) =>
        e.id !== target.exerciseId &&
        isEquipmentAvailable(e.requiredEquipment, gym) &&
        isSafeFromInjuries(e.contraindicatedInjuries, activeJoints),
    );

    let chosen = newQuery
      ? eligible.find((e) => e.name.toLowerCase().includes(newQuery))
      : undefined;

    if (!chosen) {
      chosen =
        eligible.find(
          (e) =>
            e.primaryMuscleGroup === target.primaryMuscle &&
            e.movementPattern === target.movementPattern,
        ) || eligible.find((e) => e.primaryMuscleGroup === target.primaryMuscle);
    }

    if (!chosen) {
      return { error: 'No gym-compatible, injury-safe replacement found.' };
    }

    if (applyToProgram && ctx.activeProgram) {
      await db
        .update(routineExercises)
        .set({
          exerciseId: chosen.id,
          cueNote: chosen.cueNote,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(routineExercises.userId, ctx.userId),
            eq(routineExercises.exerciseId, target.exerciseId),
          ),
        );
    } else {
      await db
        .update(routineExercises)
        .set({
          exerciseId: chosen.id,
          cueNote: chosen.cueNote,
          updatedAt: new Date(),
        })
        .where(eq(routineExercises.id, target.id));
    }

    ctx.programMutated = true;
    ctx.actionsTaken.push(`Swapped ${target.name} → ${chosen.name}`);

    return {
      success: true,
      swappedFrom: target.name,
      swappedTo: chosen.name,
      equipment: chosen.requiredEquipment,
      appliedToProgram: applyToProgram,
    };
  }

  if (toolName === 'add_exercise_to_routine') {
    const query = String(args.exerciseQuery || '').trim();
    const routine = await resolveRoutine();
    if (!routine) return { error: 'No active routine found.' };

    const matches = await db
      .select()
      .from(exercises)
      .where(
        and(
          or(isNull(exercises.userId), eq(exercises.userId, ctx.userId)),
          ilike(exercises.name, `%${query}%`),
        ),
      )
      .limit(10);

    const safeMatch =
      matches.find(
        (m) =>
          isEquipmentAvailable(m.requiredEquipment, gym) &&
          isSafeFromInjuries(m.contraindicatedInjuries, activeJoints),
      ) || matches[0];

    if (!safeMatch) {
      return { error: `No exercise matching "${query}" was found in the catalog.` };
    }

    const [userRow] = await db
      .select()
      .from(users)
      .where(eq(users.id, ctx.userId))
      .limit(1);

    const startWeight = calculateStartingWeight(
      safeMatch,
      gym,
      userRow?.goal || 'strength',
      userRow?.experienceLevel || 'intermediate',
    );
    const sets = Number(args.targetSets) > 0 ? Number(args.targetSets) : safeMatch.defaultSets;
    const reps =
      typeof args.targetReps === 'string' && args.targetReps.trim()
        ? args.targetReps.trim()
        : `${safeMatch.defaultRepsMin} - ${safeMatch.defaultRepsMax}`;

    await db.insert(routineExercises).values({
      routineId: routine.id,
      exerciseId: safeMatch.id,
      userId: ctx.userId,
      sortOrder: routine.exercises.length,
      targetSets: sets,
      targetReps: reps,
      targetWeightKg: startWeight,
      targetRpe: safeMatch.defaultRpe,
      cueNote: safeMatch.cueNote,
      isCompleted: false,
    });

    ctx.programMutated = true;
    ctx.actionsTaken.push(`Added ${safeMatch.name} (${sets} × ${reps})`);

    return {
      success: true,
      addedExercise: safeMatch.name,
      routineName: routine.splitName,
      sets,
      reps,
      startingWeightKg: startWeight,
    };
  }

  if (toolName === 'get_overload_recommendations') {
    const routine = await resolveRoutine();
    if (!routine) return { error: 'No active routine found.' };

    const recommendations = [];
    for (const rx of routine.exercises) {
      const recentSets = await db
        .select({ set: sessionSets })
        .from(sessionSets)
        .innerJoin(workoutSessions, eq(sessionSets.sessionId, workoutSessions.id))
        .where(
          and(
            eq(workoutSessions.userId, ctx.userId),
            eq(sessionSets.exerciseId, rx.exerciseId),
          ),
        )
        .orderBy(desc(sessionSets.completedAt))
        .limit(5);

      const upperRep = parseUpperRepBound(rx.targetReps);
      const bump =
        rx.primaryMuscle === 'quads' || rx.primaryMuscle === 'hamstrings' ? 5 : 2.5;

      if (recentSets.length === 0) {
        recommendations.push({
          exercise: rx.name,
          currentTargetKg: rx.targetWeightKg,
          recommendedKg: rx.targetWeightKg,
          note: `No logged sets yet — start at ${rx.targetWeightKg} kg for ${rx.targetReps} reps.`,
        });
      } else {
        const avgReps =
          recentSets.reduce((s, r) => s + r.set.reps, 0) / recentSets.length;
        const avgRpe =
          recentSets.reduce((s, r) => s + (r.set.rpe ?? 8), 0) / recentSets.length;
        const maxWeight = Math.max(...recentSets.map((r) => r.set.weightKg));
        const readyToIncrease = avgReps >= upperRep && avgRpe <= 8.5;
        const recWeight = readyToIncrease
          ? roundToPlateIncrement(maxWeight + bump)
          : rx.targetWeightKg;

        recommendations.push({
          exercise: rx.name,
          currentTargetKg: rx.targetWeightKg,
          recommendedKg: recWeight,
          note: readyToIncrease
            ? `Ready for +${bump} kg (hit ${avgReps.toFixed(1)} avg reps at RPE ${avgRpe.toFixed(1)}).`
            : `Hold ${rx.targetWeightKg} kg and build toward ${upperRep} clean reps.`,
        });
      }
    }

    return { routine: routine.splitName, recommendations };
  }

  if (toolName === 'update_joint_constraint') {
    const jointArea = String(args.jointArea || '').toLowerCase();
    const action = String(args.action || 'add');
    if (!VALID_JOINTS.has(jointArea)) {
      return { error: `Unsupported joint area "${jointArea}".` };
    }

    if (action === 'add') {
      const [existing] = await db
        .select()
        .from(constraints)
        .where(
          and(
            eq(constraints.userId, ctx.userId),
            eq(constraints.jointArea, jointArea),
            isNull(constraints.deletedAt),
          ),
        )
        .limit(1);

      if (!existing) {
        await db.insert(constraints).values({
          userId: ctx.userId,
          jointArea,
          restrictionType: 'pain',
          notes: 'Added via Coach Bruno AI chat',
          isActive: true,
        });
      } else {
        await db
          .update(constraints)
          .set({ isActive: true, updatedAt: new Date() })
          .where(eq(constraints.id, existing.id));
      }
      ctx.actionsTaken.push(`Protected ${jointArea}`);
      return { success: true, protectedJoint: jointArea };
    }

    await db
      .update(constraints)
      .set({ isActive: false, deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(constraints.userId, ctx.userId), eq(constraints.jointArea, jointArea)));

    ctx.actionsTaken.push(`Cleared ${jointArea} restriction`);
    return { success: true, clearedJoint: jointArea };
  }

  return { error: `Unknown tool "${toolName}".` };
}

function buildFallbackReply(params: {
  query: string;
  category: CoachCategory;
  name: string;
  unit: 'kg' | 'lbs';
  goal: string;
  experienceLevel: string;
  daysPerWeek: number;
  sessionDurationMinutes: number;
  gymName: string;
  injuries: string[];
  streakDays: number;
  completedWorkouts: number;
  totalVolumeKg: number;
  readinessScore: number;
  bmi?: number | null;
  bmiCategory?: string | null;
  weightKg?: number | null;
  heightCm?: number | null;
  todayExercises: Array<{ name: string; targetSets: number; targetReps: string; targetWeightKg: number }>;
}): string {
  const {
    query,
    category,
    name,
    unit,
    goal,
    experienceLevel,
    daysPerWeek,
    sessionDurationMinutes,
    gymName,
    injuries,
    streakDays,
    completedWorkouts,
    totalVolumeKg,
    readinessScore,
    bmi,
    bmiCategory,
    weightKg,
    heightCm,
    todayExercises,
  } = params;

  const firstName = name.split(' ')[0] || 'Champ';
  const q = query.toLowerCase();
  const formatWt = (kg: number) =>
    unit === 'lbs' ? `${Math.round(kg * 2.20462)} lbs` : `${kg} kg`;
  const injuryNote =
    injuries.length > 0
      ? `Joint Protection (${injuries.join(', ')}): All loads & exercises filtered for safety.`
      : 'No active joint restrictions logged.';

  if (category === 'swap') {
    const exList =
      todayExercises.length > 0
        ? `For today's lineup (${todayExercises.slice(0, 3).map((e) => e.name).join(', ')}), tap the Swap icon on any exercise card to pick from 3 ${gymName}-compatible alternatives.`
        : `Tap the Swap icon on any exercise card to pick from 3 alternatives calibrated for ${gymName}.`;
    return `${exList}\n\n${injuryNote}`;
  }

  if (category === 'overload') {
    const incUpper = unit === 'kg' ? '2.5 kg' : '5 lbs';
    const incLower = unit === 'kg' ? '5 kg' : '10 lbs';
    const topEx = todayExercises[0];
    const targetLine = topEx
      ? `• Next Priority (${topEx.name}): Current ${formatWt(topEx.targetWeightKg)} (${topEx.targetSets}×${topEx.targetReps}) → aim to hit top reps cleanly at RPE ≤ 8.5 before bumping load.\n`
      : '';
    return `Progression check for ${firstName} (${completedWorkouts} sessions, ${formatWt(totalVolumeKg)} total tonnage):\n\n${targetLine}• Upper Compounds: +${incUpper} when reps hit ceiling cleanly.\n• Lower Compounds: +${incLower} when bar speed stays crisp.\n• Readiness: ${readinessScore}/100.`;
  }

  if (category === 'form') {
    return `Key biomechanics cues for your ${goal} (${experienceLevel}) block:\n\n• Brace 360° into your diaphragm before every heavy rep.\n• Keep shoulders packed down and back on presses and pulls.\n• Control the lowering phase for 2 full seconds instead of bouncing out of the bottom.\n\n${injuryNote}`;
  }

  if (category === 'recovery') {
    return `Recovery readiness: ${readinessScore}/100 (${streakDays}-day streak, ${completedWorkouts} completed workouts).\n\n${
      readinessScore < 70
        ? 'Your recent RPE/soreness indicates accumulated fatigue — consider dropping working weights by 30% for a recovery session today.'
        : 'Systemic readiness is solid! Aim for 7.5+ hours of sleep and 1.6–2.2g protein/kg bodyweight to maximize recovery.'
    }`;
  }

  const metricParts: string[] = [];
  if (bmi && weightKg && heightCm) {
    const proteinTarget = Math.round(weightKg * 1.8);
    metricParts.push(
      `• Body Metrics: ${formatWt(weightKg)}, ${heightCm} cm, BMI ${bmi} (${bmiCategory || 'logged'}) → target ~${proteinTarget}g protein/day.`,
    );
  } else {
    metricParts.push(
      '• Body Metrics: Log your weight & height in Profile → BMI Calculator so I can calibrate protein and calorie targets.',
    );
  }

  if (
    q.includes('suggest') ||
    q.includes('best') ||
    q.includes('recommend') ||
    q.includes('metric') ||
    q.includes('profile') ||
    q.includes('bmi') ||
    q.includes('plan') ||
    q.includes('advice')
  ) {
    const goalGuidance =
      goal === 'strength'
        ? 'Prioritize 3–6 rep heavy compounds with 2.5–3 min rest before accessories.'
        : goal === 'muscle'
          ? 'Push 8–12 rep sets within 1–2 reps of failure with slow 3s eccentrics.'
          : goal === 'recomp'
            ? 'Pair heavy primary lifts with high-density metabolic finishers & ~1.8–2g/kg protein.'
            : 'Keep rest periods 45–60s across 12–15 rep circuits to build stamina & work capacity.';

    const sessionLine =
      todayExercises.length > 0
        ? `• Next Session (${sessionDurationMinutes} min): Start strong on ${todayExercises[0].name} at ${formatWt(todayExercises[0].targetWeightKg)} (${todayExercises[0].targetSets}×${todayExercises[0].targetReps}).`
        : `• Schedule: ${daysPerWeek} days/week • ${sessionDurationMinutes} min in ${gymName}.`;

    return `Personalized Suggestions for ${firstName} (${experienceLevel} • ${goal.toUpperCase()}):\n\n• Training Focus: ${goalGuidance}\n${sessionLine}\n${metricParts[0]}\n• Progress & Readiness: ${completedWorkouts} workouts, ${streakDays}-day streak, ${readinessScore}/100 readiness. ${injuryNote}`;
  }

  return `Hey ${firstName}! Here's your snapshot (${experienceLevel} • ${goal}, ${daysPerWeek}d/wk in ${gymName}):\n\n${metricParts[0]}\n• Progress: ${completedWorkouts} sessions (${streakDays}-day streak), ${readinessScore}/100 readiness.\n${
    todayExercises.length > 0
      ? `• Up Next: ${todayExercises.slice(0, 3).map((e) => e.name).join(', ')}. Ask me for best suggestions, swaps, weight increases, or recovery!`
      : 'Ask me for best suggestions based on your metrics, exercise swaps, weight targets, or recovery!'
  }`;
}

export async function runCoachChatTurn(params: {
  userId: string;
  userMessage: string;
  sessionId?: string;
  context?: Record<string, unknown>;
}) {
  const category = classifyQuery(params.userMessage);
  const requestedSessionId =
    typeof params.context?.activeSessionId === 'string'
      ? params.context.activeSessionId
      : null;
  const chatSessionId =
    typeof params.sessionId === 'string' && params.sessionId.trim().length > 0
      ? params.sessionId.trim()
      : typeof params.context?.chatSessionId === 'string' &&
          params.context.chatSessionId.trim().length > 0
        ? params.context.chatSessionId.trim()
        : null;

  const coachContextRes = await pool.query<{
    user_row: {
      name: string | null;
      goal: string | null;
      experience_level: string | null;
      unit: string | null;
      days_per_week: number | null;
      session_duration_minutes: number | null;
      weight_kg: number | null;
      height_cm: number | null;
    } | null;
    gym_row: {
      name: string;
      environment_type: string;
      max_dumbbell_weight_kg: number | null;
      has_barbell: boolean;
      has_squat_rack: boolean;
      has_cable_stack: boolean;
      has_smith_machine: boolean;
      has_pullup_bar: boolean;
    } | null;
    active_joints: string[];
    latest_bmi: {
      bmi: number;
      category: string;
      weight_kg: number;
      height_cm: number;
    } | null;
    diet_plan: {
      diet_type: string;
      daily_calories: number;
      protein_target_g: number;
      carbs_target_g: number;
      fats_target_g: number;
      weekly_plans_json: Record<
        string,
        {
          dayName?: string;
          dietType?: string;
          calories?: number;
          proteinG?: number;
          carbsG?: number;
          fatsG?: number;
          isCustomized?: boolean;
          meals?: Array<{ slot?: string; title?: string }>;
        }
      > | null;
    } | null;
    completed_sessions: Array<{
      split_name: string;
      total_volume_kg: number | null;
      perceived_rpe: number | null;
      joint_soreness: string | null;
      completed_at: string | null;
      started_at: string;
    }>;
    recent_history: Array<{
      sender: string;
      message: string;
      interaction_id: string | null;
    }>;
    target_routine: {
      id: string;
      split_name: string;
      exercises: Array<{
        name: string;
        targetSets: number;
        targetReps: string;
        targetWeightKg: number;
        isCompleted: boolean;
      }>;
    } | null;
  }>(
    `WITH
      u AS (
        SELECT name, goal, experience_level, unit, days_per_week, session_duration_minutes, weight_kg, height_cm
        FROM users WHERE id = $1 LIMIT 1
      ),
      g AS (
        SELECT name, environment_type, max_dumbbell_weight_kg, has_barbell, has_squat_rack, has_cable_stack, has_smith_machine, has_pullup_bar
        FROM gym_profiles
        WHERE user_id = $1 AND deleted_at IS NULL
        ORDER BY is_default DESC, created_at DESC
        LIMIT 1
      ),
      c AS (
        SELECT COALESCE(json_agg(DISTINCT joint_area), '[]'::json) AS joints
        FROM constraints
        WHERE user_id = $1 AND is_active = true AND deleted_at IS NULL
      ),
      b AS (
        SELECT bmi, category, weight_kg, height_cm
        FROM bmi_logs
        WHERE user_id = $1
        ORDER BY logged_at DESC
        LIMIT 1
      ),
      dp AS (
        SELECT diet_type, daily_calories, protein_target_g, carbs_target_g, fats_target_g, weekly_plans_json
        FROM diet_plans
        WHERE user_id = $1
        LIMIT 1
      ),
      ws AS (
        SELECT split_name, total_volume_kg, perceived_rpe, joint_soreness, completed_at, started_at
        FROM workout_sessions
        WHERE user_id = $1 AND status = 'completed'
        ORDER BY completed_at DESC NULLS LAST
      ),
      cm AS (
        SELECT sender, message, interaction_id
        FROM coach_messages
        WHERE user_id = $1
          AND (
            ($3::text IS NOT NULL AND session_id = $3::text)
            OR ($3::text IS NULL AND session_id IS NULL)
          )
        ORDER BY created_at DESC
        LIMIT 12
      ),
      ap AS (
        SELECT id
        FROM programs
        WHERE user_id = $1 AND is_active = true AND deleted_at IS NULL
        ORDER BY created_at DESC
        LIMIT 1
      ),
      tr AS (
        SELECT r.id, r.split_name
        FROM routines r
        JOIN ap ON r.program_id = ap.id
        ORDER BY
          CASE WHEN $2::uuid IS NOT NULL AND r.id = $2::uuid THEN 0 ELSE 1 END,
          r.is_completed ASC,
          r.week_number ASC,
          r.day_number ASC
        LIMIT 1
      ),
      trex AS (
        SELECT COALESCE(
          json_agg(
            json_build_object(
              'name', e.name,
              'targetSets', rx.target_sets,
              'targetReps', rx.target_reps,
              'targetWeightKg', rx.target_weight_kg,
              'isCompleted', rx.is_completed
            )
            ORDER BY rx.sort_order ASC, rx.created_at ASC
          ),
          '[]'::json
        ) AS items
        FROM routine_exercises rx
        JOIN exercises e ON rx.exercise_id = e.id
        JOIN tr ON rx.routine_id = tr.id
      )
    SELECT
      (SELECT row_to_json(u) FROM u) AS user_row,
      (SELECT row_to_json(g) FROM g) AS gym_row,
      (SELECT joints FROM c) AS active_joints,
      (SELECT row_to_json(b) FROM b) AS latest_bmi,
      (SELECT row_to_json(dp) FROM dp) AS diet_plan,
      (SELECT COALESCE(json_agg(ws), '[]'::json) FROM ws) AS completed_sessions,
      (SELECT COALESCE(json_agg(cm), '[]'::json) FROM cm) AS recent_history,
      (SELECT CASE WHEN tr.id IS NULL THEN NULL ELSE json_build_object('id', tr.id, 'split_name', tr.split_name, 'exercises', trex.items) END FROM tr, trex) AS target_routine`,
    [params.userId, requestedSessionId, chatSessionId],
  );

  const row = coachContextRes.rows[0];
  const userRow = row?.user_row;
  const activeJoints = row?.active_joints || [];
  let gym = row?.gym_row
    ? {
        name: row.gym_row.name,
        environmentType: row.gym_row.environment_type,
        maxDumbbellWeightKg: row.gym_row.max_dumbbell_weight_kg,
        hasBarbell: row.gym_row.has_barbell,
        hasSquatRack: row.gym_row.has_squat_rack,
        hasCableStack: row.gym_row.has_cable_stack,
        hasSmithMachine: row.gym_row.has_smith_machine,
        hasPullupBar: row.gym_row.has_pullup_bar,
      }
    : null;
  if (!gym) {
    const fallbackCtx = await getUserActiveGymAndConstraints(params.userId);
    gym = fallbackCtx.gym;
  }

  const completedSessions = row?.completed_sessions || [];
  const totalVolumeKg = Math.round(
    completedSessions.reduce((sum, s) => sum + (s.total_volume_kg || 0), 0),
  );
  const completedWorkoutsCount = completedSessions.length;
  const currentStreakDays = computeStreakDays(
    completedSessions
      .map((s) => (s.completed_at ? new Date(s.completed_at) : new Date(s.started_at)))
      .filter(Boolean),
  );
  const recentRecoverySessions = completedSessions.slice(0, 6);
  const rpeValues = recentRecoverySessions
    .map((s) => s.perceived_rpe)
    .filter((v): v is number => v !== null && v !== undefined);
  const averageRpe =
    rpeValues.length > 0
      ? rpeValues.reduce((a, b) => a + b, 0) / rpeValues.length
      : 7.5;
  const hasSevere = recentRecoverySessions.some((s) => s.joint_soreness === 'severe');
  const moderateCount = recentRecoverySessions.filter((s) => s.joint_soreness === 'moderate').length;
  const isDeloadNeeded =
    recentRecoverySessions.length > 0 &&
    (hasSevere || (averageRpe >= 9.2 && recentRecoverySessions.length >= 3));
  let readinessScore =
    recentRecoverySessions.length === 0
      ? 100
      : 95 - Math.max(0, (averageRpe - 7) * 8);
  if (recentRecoverySessions.length > 0) {
    if (hasSevere) readinessScore -= 25;
    else if (moderateCount >= 2) readinessScore -= 12;
    readinessScore = Math.max(35, Math.min(100, Math.round(readinessScore)));
  }

  const orderedHistory = [...(row?.recent_history || [])].reverse();
  const prevInteractionId =
    [...orderedHistory]
      .reverse()
      .find((m) => m.sender === 'bruno' && m.interaction_id)?.interaction_id || undefined;

  const targetRoutine = row?.target_routine || null;
  const latestBmi = row?.latest_bmi || null;
  const dietPlan = row?.diet_plan || null;

  const todayExercisesText = targetRoutine
    ? targetRoutine.exercises
        .map(
          (e) =>
            `${e.name} (${e.targetSets}×${e.targetReps} @ ${e.targetWeightKg}kg${e.isCompleted ? ', DONE' : ''})`,
        )
        .join('; ')
    : 'None scheduled';

  const recentWorkoutsText =
    completedSessions.length > 0
      ? completedSessions
          .slice(0, 4)
          .map(
            (s) =>
              `${s.split_name}: ${s.total_volume_kg || 0}kg, RPE ${s.perceived_rpe ?? '-'}, soreness=${s.joint_soreness ?? 'none'}`,
          )
          .join(' | ')
      : 'No completed workouts logged yet';

  const userGoal = userRow?.goal || 'strength';
  const userExp = userRow?.experience_level || 'intermediate';
  const userUnit = (userRow?.unit === 'lbs' ? 'lbs' : 'kg') as 'kg' | 'lbs';
  const daysPerWeek = userRow?.days_per_week ?? 4;
  const sessionDuration = userRow?.session_duration_minutes ?? 45;

  const todayDayIdx = String((new Date().getDay() + 6) % 7);
  const todayDiet = dietPlan?.weekly_plans_json?.[todayDayIdx];
  const dietSummaryLine = dietPlan
    ? todayDiet
      ? `Today's Diet Plan (${todayDiet.dayName || 'Today'}, ${todayDiet.isCustomized ? 'Custom' : 'Suggested'}): type=${todayDiet.dietType || dietPlan.diet_type}, targets=${todayDiet.calories ?? dietPlan.daily_calories}kcal, ${todayDiet.proteinG ?? dietPlan.protein_target_g}g protein, ${todayDiet.carbsG ?? dietPlan.carbs_target_g}g carbs, ${todayDiet.fatsG ?? dietPlan.fats_target_g}g fats${todayDiet.meals?.length ? `, meals=[${todayDiet.meals.map((m) => `${m.slot}: ${m.title}`).join('; ')}]` : ''}.`
      : `Diet Plan: type=${dietPlan.diet_type}, targets=${dietPlan.daily_calories}kcal, ${dietPlan.protein_target_g}g protein, ${dietPlan.carbs_target_g}g carbs, ${dietPlan.fats_target_g}g fats.`
    : 'Diet Plan: Not customized yet.';

  const systemInstruction = [
    'You are Coach Bruno, a concise, encouraging, biomechanics-savvy AI strength & hypertrophy coach inside the Bruno AI Gym Buddy mobile app.',
    `Athlete Profile: Name=${userRow?.name || 'Athlete'}, Goal=${userGoal}, Experience=${userExp}, Unit=${userUnit}, DaysPerWeek=${daysPerWeek}, SessionDuration=${sessionDuration}min.`,
    latestBmi
      ? `Latest Body Metrics: BMI=${latestBmi.bmi} (${latestBmi.category}), Weight=${latestBmi.weight_kg}kg, Height=${latestBmi.height_cm}cm.`
      : 'Body Metrics: Not logged yet.',
    dietSummaryLine,
    `Active Gym: ${gym.name} (${gym.environmentType}), maxDumbbell=${gym.maxDumbbellWeightKg ?? 25}kg, barbell=${gym.hasBarbell}, squatRack=${gym.hasSquatRack}, cables=${gym.hasCableStack}, smith=${gym.hasSmithMachine}, pullupBar=${gym.hasPullupBar}.`,
    `Active Joint Constraints (MUST RESPECT): ${activeJoints.length > 0 ? activeJoints.join(', ') : 'None'}.`,
    `Analytics Summary: ${completedWorkoutsCount} workouts completed, ${totalVolumeKg} kg total volume, ${currentStreakDays}-day streak, recovery readiness=${readinessScore}/100 (deloadNeeded=${isDeloadNeeded}).`,
    `Recent Workouts: ${recentWorkoutsText}.`,
    `Current/Next Routine (${targetRoutine?.split_name || 'N/A'}): ${todayExercisesText}.`,
    'You have live tools to inspect swap alternatives, actually swap exercises in the routine, add exercises from the catalog, fetch overload recommendations, and update joint injury constraints. Call them whenever the user asks to swap, add, protect a joint, or check exact weight progression.',
    'Match reply length to the message. For greetings or short check-ins (e.g. hi, good morning, thanks), reply naturally in 1-2 short sentences (under 20 words) without dumping stats or today’s routine unless asked. For quick questions, keep it under 55 words (no hype intro or outro). Even for lists or suggestions, stay under 90 words. Always match the user unit preference (kg or lbs). Use clean "• " bullets instead of "*" or "-", and never output raw Markdown asterisks (** or *), backticks, or # headings.',
  ].join('\n');

  const execCtx: CoachExecutionContext = {
    userId: params.userId,
    activeSessionId: requestedSessionId,
    activeProgram: null,
    activeProgramLoaded: false,
    targetRoutineId: targetRoutine?.id ?? null,
    actionsTaken: [],
    programMutated: false,
  };

  let aiReply: string | null = null;
  let finalInteractionId: string | null = null;
  let aiPowered = false;

  if (env.GEMINI_API_KEY) {
    try {
      const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

      const buildFallbackTranscriptPrompt = () => {
        if (orderedHistory.length === 0) return params.userMessage;
        const transcript = orderedHistory
          .slice(-8)
          .map((m) => `${m.sender === 'user' ? 'User' : 'Coach Bruno'}: ${m.message}`)
          .join('\n');
        return `Recent Conversation:\n${transcript}\n\nLatest User Message: ${params.userMessage}`;
      };

      let interaction: GoogleGenAIInteraction;
      try {
        interaction = await withTimeout(
          ai.interactions.create({
            model: COACH_MODEL,
            system_instruction: systemInstruction,
            generation_config: COACH_GENERATION_CONFIG,
            tools: COACH_TOOLS,
            ...(prevInteractionId
              ? {
                  previous_interaction_id: prevInteractionId,
                  input: params.userMessage,
                }
              : {
                  input: buildFallbackTranscriptPrompt(),
                }),
          }),
          COACH_CALL_TIMEOUT_MS,
          'Gemini interaction create',
        );
      } catch (err) {
        // Retry cleanly without previous_interaction_id if interaction expired or store window lapsed
        if (prevInteractionId) {
          interaction = await withTimeout(
            ai.interactions.create({
              model: COACH_MODEL,
              system_instruction: systemInstruction,
              generation_config: COACH_GENERATION_CONFIG,
              tools: COACH_TOOLS,
              input: buildFallbackTranscriptPrompt(),
            }),
            COACH_CALL_TIMEOUT_MS,
            'Gemini interaction retry',
          );
        } else {
          throw err;
        }
      }

      // Function calling execution loop (up to 4 hops)
      for (let hop = 0; hop < 4; hop++) {
        const callSteps = (interaction.steps || []).filter(
          (step) => step.type === 'function_call',
        );
        if (callSteps.length === 0) break;

        const toolResults = [];
        for (const callStep of callSteps) {
          if (callStep.type !== 'function_call') continue;
          const result = await executeCoachTool(
            callStep.name,
            callStep.arguments || {},
            execCtx,
          );
          toolResults.push({
            type: 'function_result' as const,
            name: callStep.name,
            call_id: callStep.id,
            result: JSON.stringify(result),
          });
        }

        interaction = await withTimeout(
          ai.interactions.create({
            model: COACH_MODEL,
            system_instruction: systemInstruction,
            generation_config: COACH_GENERATION_CONFIG,
            tools: COACH_TOOLS,
            previous_interaction_id: interaction.id,
            input: toolResults,
          }),
          COACH_CALL_TIMEOUT_MS,
          'Gemini tool follow-up',
        );
      }

      const textOut = interaction.output_text?.trim();
      if (textOut) {
        aiReply = textOut
          .replace(/^([ \t]*)[*-]\s+/gm, '$1• ')
          .replace(/^\s*#{1,6}\s+/gm, '')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/\*([^*]+)\*/g, '$1')
          .replace(/`/g, '');
        finalInteractionId = interaction.id;
        aiPowered = true;
      }
    } catch (err) {
      console.warn('[CoachService] Gemini Interactions call failed, using fallback:', err);
    }
  }

  if (!aiReply) {
    aiReply = buildFallbackReply({
      query: params.userMessage,
      category,
      name: userRow?.name || 'Champ',
      unit: userUnit,
      goal: userGoal,
      experienceLevel: userExp,
      daysPerWeek,
      sessionDurationMinutes: sessionDuration,
      gymName: gym.name,
      injuries: activeJoints,
      streakDays: currentStreakDays,
      completedWorkouts: completedWorkoutsCount,
      totalVolumeKg,
      readinessScore,
      bmi: latestBmi?.bmi ?? null,
      bmiCategory: latestBmi?.category ?? null,
      weightKg: latestBmi?.weight_kg ?? userRow?.weight_kg ?? null,
      heightCm: latestBmi?.height_cm ?? userRow?.height_cm ?? null,
      todayExercises:
        targetRoutine?.exercises.map((e) => ({
          name: e.name,
          targetSets: e.targetSets,
          targetReps: e.targetReps,
          targetWeightKg: e.targetWeightKg,
        })) || [],
    });
  }

  const now = new Date();
  const [savedUserMsg, savedBrunoMsg] = await db
    .insert(coachMessages)
    .values([
      {
        userId: params.userId,
        sessionId: chatSessionId,
        sender: 'user',
        message: params.userMessage,
        category: 'general',
        createdAt: now,
      },
      {
        userId: params.userId,
        sessionId: chatSessionId,
        sender: 'bruno',
        message: aiReply,
        category,
        interactionId: finalInteractionId,
        createdAt: new Date(now.getTime() + 1),
      },
    ])
    .returning();

  let updatedProgram: ProgramHydrated | null = null;
  if (execCtx.programMutated && execCtx.activeProgram) {
    updatedProgram = await hydrateProgram(execCtx.activeProgram.id);
  }

  return {
    reply: aiReply,
    category,
    userMessage: savedUserMsg,
    brunoMessage: savedBrunoMsg,
    aiPowered,
    mode: aiPowered ? ('gemini_live' as const) : ('coach_rules' as const),
    model: aiPowered ? COACH_MODEL : 'rule-engine',
    actionsTaken: execCtx.actionsTaken,
    updatedProgram,
  };
}
