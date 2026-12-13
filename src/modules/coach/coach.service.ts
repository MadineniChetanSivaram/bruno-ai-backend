import { GoogleGenAI, type GoogleGenAIInteraction } from '@google/genai';
import { env } from '../../config/env.js';
import { db, pool } from '../../db/connection.js';
import { coachMessages } from '../../db/schema.js';
import { computeStreakDays } from '../analytics/analytics.routes.js';
import {
  getUserActiveGymAndConstraints,
  hydrateProgram,
  type ProgramHydrated,
} from '../programs/programs.service.js';
import {
  type AiClientAction,
  COACH_TOOLS,
  type CoachExecutionContext,
  type CoachSyncFlags,
  computeBmiCategory,
  executeCoachTool,
} from './coach.tools.js';

export type CoachCategory = 'swap' | 'overload' | 'form' | 'recovery' | 'general';

export interface CoachMediaAttachment {
  kind: 'image' | 'video' | 'audio' | 'document';
  mimeType: string;
  buffer: Buffer;
  fileName?: string;
}

type CoachInputBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data?: string; uri?: string; mime_type: string }
  | { type: 'video'; data?: string; uri?: string; mime_type: string }
  | { type: 'audio'; data?: string; uri?: string; mime_type: string }
  | { type: 'document'; data?: string; uri?: string; mime_type: string };

export const COACH_MODEL = 'gemini-3.5-flash-lite';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeUuidParam(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}
const COACH_GENERATION_CONFIG = {
  thinking_level: 'minimal' as const,
  max_output_tokens: 700,
};
const COACH_CALL_TIMEOUT_MS = 22_000;
const COACH_MEDIA_CALL_TIMEOUT_MS = 45_000;
const INLINE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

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
    lower.includes('bmi') ||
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

function tryInlineBmiCalculation(query: string): string | null {
  const q = query.toLowerCase();
  if (!q.includes('bmi')) return null;

  const weightKgMatch = q.match(/(\d+(?:\.\d+)?)\s*(?:kg|kgs|kilograms?)/i);
  const weightLbsMatch = q.match(/(\d+(?:\.\d+)?)\s*(?:lb|lbs|pounds?)/i);
  const heightCmMatch = q.match(/(\d+(?:\.\d+)?)\s*(?:cm|cms|centimeters?)/i);
  const heightMMatch = q.match(/(\d+(?:\.\d+)?)\s*(?:m|meters?)\b/i);
  const ftInMatch = q.match(/(\d)\s*(?:'|ft|feet)\s*(\d{1,2})?/i);

  let weightKg = weightKgMatch
    ? parseFloat(weightKgMatch[1])
    : weightLbsMatch
      ? Number((parseFloat(weightLbsMatch[1]) / 2.20462).toFixed(1))
      : null;

  let heightCm = heightCmMatch
    ? parseFloat(heightCmMatch[1])
    : heightMMatch && parseFloat(heightMMatch[1]) < 2.6
      ? Number((parseFloat(heightMMatch[1]) * 100).toFixed(1))
      : ftInMatch
        ? Number(((parseInt(ftInMatch[1], 10) * 12 + (ftInMatch[2] ? parseInt(ftInMatch[2], 10) : 0)) * 2.54).toFixed(1))
        : null;

  if (!weightKg || !heightCm || weightKg <= 20 || heightCm <= 80) return null;

  const hM = heightCm / 100;
  const bmi = Number((weightKg / (hM * hM)).toFixed(1));
  const category = computeBmiCategory(bmi);
  const minHealthy = Number((18.5 * hM * hM).toFixed(1));
  const maxHealthy = Number((24.9 * hM * hM).toFixed(1));
  const proteinG = Math.round(weightKg * 1.9);

  return `BMI Calculation (${weightKg} kg, ${heightCm} cm):\n\n• BMI: ${bmi} (${category})\n• Healthy Weight Range: ${minHealthy}–${maxHealthy} kg\n• Suggested Daily Protein: ~${proteinG}g/day`;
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

  const inlineBmi = tryInlineBmiCalculation(query);
  if (inlineBmi) return inlineBmi;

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
    return `Weight & Progression check for ${firstName} (${completedWorkouts} sessions, ${formatWt(totalVolumeKg)} total tonnage):\n\n${targetLine}• Upper Compounds: +${incUpper} when reps hit ceiling cleanly.\n• Lower Compounds: +${incLower} when bar speed stays crisp.\n• Readiness: ${readinessScore}/100.`;
  }

  if (category === 'form') {
    return `Key biomechanics cues for your ${goal} (${experienceLevel}) block:\n\n• Brace 360° into your diaphragm before every heavy rep.\n• Pack your lats down and back to keep shoulders stable.\n• Control the lowering phase for 2 full seconds instead of bouncing out of the bottom.\n\n${injuryNote}`;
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
      '• Body Metrics: Give me your weight and height (e.g. "Calculate my BMI for 75kg 175cm") and I can log it and calibrate your targets.',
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
      ? `• Up Next: ${todayExercises.slice(0, 3).map((e) => e.name).join(', ')}. Ask me to change your plan, calculate/log BMI, analyze weights, update diet, or swap exercises!`
      : 'Ask me to change your plan, calculate/log BMI, analyze weights, update diet, or adjust your schedule!'
  }`;
}

export async function runCoachChatTurn(params: {
  userId: string;
  userMessage: string;
  sessionId?: string;
  context?: Record<string, unknown>;
  attachments?: CoachMediaAttachment[];
}) {
  const attachments = params.attachments?.filter((a) => a.buffer.byteLength > 0) || [];
  const hasMedia = attachments.length > 0;
  const category = classifyQuery(params.userMessage);
  const requestedSessionId = normalizeUuidParam(params.context?.activeSessionId);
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
      weekly_schedule: Record<string, string> | null;
      sound_enabled: boolean | null;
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
    gyms_list: Array<{ name: string; environmentType: string; isDefault: boolean }>;
    active_joints: string[];
    bmi_history: Array<{
      bmi: number;
      category: string;
      weight_kg: number;
      height_cm: number;
      logged_at: string;
    }>;
    diet_plan: {
      diet_type: string;
      meals_per_day: number;
      allergies: string;
      daily_calories: number;
      protein_target_g: number;
      carbs_target_g: number;
      fats_target_g: number;
    } | null;
    notif_settings: {
      push_enabled: boolean;
      workout_reminders: boolean;
      diet_reminders: boolean;
      coach_updates: boolean;
      reminder_hour: number;
      reminder_minute: number;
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
    active_program_meta: {
      name: string;
      split_type: string;
      current_week: number;
      total_weeks: number;
    } | null;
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
        SELECT name, goal, experience_level, unit, days_per_week, session_duration_minutes, weight_kg, height_cm, weekly_schedule, sound_enabled
        FROM users WHERE id = $1 LIMIT 1
      ),
      g AS (
        SELECT name, environment_type, max_dumbbell_weight_kg, has_barbell, has_squat_rack, has_cable_stack, has_smith_machine, has_pullup_bar
        FROM gym_profiles
        WHERE user_id = $1 AND deleted_at IS NULL
        ORDER BY is_default DESC, created_at DESC
        LIMIT 1
      ),
      gl AS (
        SELECT name, environment_type AS "environmentType", is_default AS "isDefault"
        FROM gym_profiles
        WHERE user_id = $1 AND deleted_at IS NULL
        ORDER BY is_default DESC, created_at DESC
      ),
      c AS (
        SELECT COALESCE(json_agg(DISTINCT joint_area), '[]'::json) AS joints
        FROM constraints
        WHERE user_id = $1 AND is_active = true AND deleted_at IS NULL
      ),
      bh AS (
        SELECT bmi, category, weight_kg, height_cm, logged_at
        FROM bmi_logs
        WHERE user_id = $1
        ORDER BY logged_at DESC
        LIMIT 5
      ),
      dp AS (
        SELECT diet_type, meals_per_day, allergies, daily_calories, protein_target_g, carbs_target_g, fats_target_g
        FROM diet_plans
        WHERE user_id = $1
        LIMIT 1
      ),
      ns AS (
        SELECT push_enabled, workout_reminders, diet_reminders, coach_updates, reminder_hour, reminder_minute
        FROM notification_settings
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
        SELECT id, name, split_type, current_week, total_weeks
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
      (SELECT COALESCE(json_agg(gl), '[]'::json) FROM gl) AS gyms_list,
      (SELECT joints FROM c) AS active_joints,
      (SELECT COALESCE(json_agg(bh), '[]'::json) FROM bh) AS bmi_history,
      (SELECT row_to_json(dp) FROM dp) AS diet_plan,
      (SELECT row_to_json(ns) FROM ns) AS notif_settings,
      (SELECT COALESCE(json_agg(ws), '[]'::json) FROM ws) AS completed_sessions,
      (SELECT COALESCE(json_agg(cm), '[]'::json) FROM cm) AS recent_history,
      (SELECT row_to_json(ap) FROM ap) AS active_program_meta,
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
  const bmiHistory = row?.bmi_history || [];
  const latestBmi = bmiHistory[0] || null;
  const dietPlan = row?.diet_plan || null;
  const notifSettings = row?.notif_settings || null;
  const activeProgMeta = row?.active_program_meta || null;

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

  const dayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const fullDayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const rawClientDayIdx = params.context?.clientDayIndex;
  const clientDayIndex =
    typeof rawClientDayIdx === 'number' &&
    Number.isInteger(rawClientDayIdx) &&
    rawClientDayIdx >= 0 &&
    rawClientDayIdx <= 6
      ? rawClientDayIdx
      : (new Date().getDay() + 6) % 7;
  const todayDayName = fullDayNames[clientDayIndex];
  const todayScheduleKey = userRow?.weekly_schedule?.[String(clientDayIndex)] || 'rest';

  const scheduleSummary = userRow?.weekly_schedule
    ? dayNames
        .map((d, idx) => `${d}=${userRow.weekly_schedule?.[String(idx)] || 'rest'}`)
        .join(', ')
    : 'Default schedule';

  const systemInstruction = [
    'You are Coach Bruno, the full-control AI strength coach, nutritionist, and fitness assistant inside the Bruno AI Gym Buddy mobile app.',
    `TODAY: ${todayDayName} (dayIndex=${clientDayIndex}, currently scheduled="${todayScheduleKey}").`,
    `Athlete Profile: Name=${userRow?.name || 'Athlete'}, Goal=${userGoal}, Experience=${userExp}, Unit=${userUnit}, DaysPerWeek=${daysPerWeek}, SessionDuration=${sessionDuration}min.`,
    `Weekly Schedule (Mon-Sun): ${scheduleSummary}.`,
    activeProgMeta
      ? `Active Program: "${activeProgMeta.name}" (${activeProgMeta.split_type}, Week ${activeProgMeta.current_week}/${activeProgMeta.total_weeks}).`
      : 'Active Program: None yet.',
    latestBmi
      ? `Latest Body Metrics: BMI=${latestBmi.bmi} (${latestBmi.category}), Weight=${latestBmi.weight_kg}kg, Height=${latestBmi.height_cm}cm (${bmiHistory.length} BMI log entries).`
      : `Body Metrics: weight=${userRow?.weight_kg ?? 'unset'}kg, height=${userRow?.height_cm ?? 'unset'}cm (No BMI logs yet).`,
    dietPlan
      ? `Diet Plan: type=${dietPlan.diet_type}, meals=${dietPlan.meals_per_day}/day, allergies="${dietPlan.allergies || 'none'}", targets=${dietPlan.daily_calories}kcal, ${dietPlan.protein_target_g}g protein, ${dietPlan.carbs_target_g}g carbs, ${dietPlan.fats_target_g}g fats.`
      : 'Diet Plan: Not customized yet.',
    `Active Gym: ${gym.name} (${gym.environmentType}), maxDumbbell=${gym.maxDumbbellWeightKg ?? 25}kg, barbell=${gym.hasBarbell}, squatRack=${gym.hasSquatRack}, cables=${gym.hasCableStack}, smith=${gym.hasSmithMachine}, pullupBar=${gym.hasPullupBar}. Available Gyms: ${(row?.gyms_list || []).map((g) => `${g.name}${g.isDefault ? ' [active]' : ''}`).join(', ') || gym.name}.`,
    `Active Joint Constraints (MUST RESPECT): ${activeJoints.length > 0 ? activeJoints.join(', ') : 'None'}.`,
    notifSettings
      ? `Notifications: push=${notifSettings.push_enabled}, workoutReminders=${notifSettings.workout_reminders}, dietReminders=${notifSettings.diet_reminders}, reminderTime=${String(notifSettings.reminder_hour).padStart(2, '0')}:${String(notifSettings.reminder_minute).padStart(2, '0')}.`
      : 'Notifications: Default settings.',
    `Analytics Summary: ${completedWorkoutsCount} workouts completed, ${totalVolumeKg} kg total volume, ${currentStreakDays}-day streak, recovery readiness=${readinessScore}/100 (deloadNeeded=${isDeloadNeeded}).`,
    `Recent Workouts: ${recentWorkoutsText}.`,
    `Current/Next Routine (${targetRoutine?.split_name || 'N/A'}): ${todayExercisesText}.`,
    'YOU HAVE FULL CONTROL OVER EVERY BUTTON, SCREEN, SETTING & DATA IN THE APP VIA TOOLS: Change today/weekday routine & exercises (set_day_workout_routine), complete/finish today or past workouts with sets/RPE (complete_workout_session), inspect the program (get_program_overview), rebuild the full training program/goal/days/duration (regenerate_workout_program), rearrange Mon-Sun days (update_weekly_schedule), swap/add/edit sets-reps-weight-RPE/remove exercises (swap_routine_exercise, add_exercise_to_routine, update_routine_exercise, remove_exercise_from_routine, get_swap_alternatives), calculate & log BMI (calculate_and_log_bmi), run deep weight & PR analysis (get_weight_and_bmi_analysis, get_overload_recommendations), update joint protections (update_joint_constraint), update diet plans (update_diet_plan), update name/units/sound/goal/level (update_user_profile), manage gyms (manage_gym_profile), manage notifications & send reminders (manage_notifications), AND control any UI button/screen/modal/toggle via control_app_ui (navigate_tab across today/plan/ai/stats/profile & open Profile sheets account/bmi/schedule/injuries/reminders/units, set_theme light/dark/toggle, set_sound, set_notif_sound, set_unit kg/lbs, notifications_ui open_inbox/close_inbox/test_notification, select_calendar_day, workout_ui start_workout/open_exercises_list/open_swap_modal/open_add_exercise_modal/open_split_picker, plan_ui share_plan/open_day_modal/open_exercise_library, stats_ui split/muscle/weekMode/day filters, account_ui open_login/open_register/upload_photo_gallery/upload_photo_camera/sync_now/logout, coach_ui new_chat/open_history/clear_history/open_camera/open_photos/open_files/start_voice_note).',
    'CRITICAL RULE FOR APP BUTTONS & ACTIONS: Whenever the user asks to open a page/tab/modal/sheet, switch light/dark theme, toggle sound or notification sound, change units (kg/lbs), start or finish a workout, select a calendar day, open exercise swap/library, filter stats, share plan, upload photo, open camera/files, manage notifications, or log out/sync — ALWAYS call the matching tool (e.g., control_app_ui / complete_workout_session / update_user_profile / manage_notifications) rather than telling the user to tap the button themselves!',
    'CRITICAL RULE FOR CHANGING TODAY OR ANY DAY ROUTINE: Whenever the user asks to change/replace/set today\'s routine (e.g., "change routine to pull", "make today pull day", "give me push workout today", or replacing a Rest Day with a workout), ALWAYS call "set_day_workout_routine" with day="today" and the requested splitType (+ optional exerciseQueries). Do NOT leave today scheduled as "rest" when they asked for a workout, and do NOT use multiple swap_routine_exercise calls to rebuild a whole split!',
    'MULTIMODAL ANALYSIS (IMAGES, VIDEOS, DOCUMENTS & VOICE): When the user attaches an image, video, document (PDF, CSV, workout/diet sheet, lab report, plan file), or voice message, inspect or listen to it carefully. For exercise form videos or photos: evaluate bar/limb path, joint alignment, depth/ROM, tempo, and safety risks, and recommend concrete technique cues or weight/swap adjustments (respecting active joint constraints). For gym equipment photos: identify the machine/gear and explain how to set it up or swap it into today\'s workout. For PDF/spreadsheet/text workout or nutrition documents: summarize insights, extract key numbers, and apply any requested updates via your tools. For voice notes: respond directly and run any requested tools.',
    'Formatting rules: Match reply depth to the request — short natural reply for greetings (<20 words); concise actionable summary (<85 words) for normal actions; detailed structured bullets (<160 words) for multi-metric BMI/weight analyses, image/video form breakdowns, or full plan overviews. Always match the user unit preference (kg or lbs). Use clean "• " bullets instead of "*" or "-", and never output raw Markdown asterisks (** or *), backticks, or # headings.',
  ].join('\n');

  const emptySyncFlags: CoachSyncFlags = {
    programUpdated: false,
    profileUpdated: false,
    scheduleUpdated: false,
    constraintsUpdated: false,
    gymUpdated: false,
    dietUpdated: false,
    bmiUpdated: false,
    notificationsUpdated: false,
  };

  const execCtx: CoachExecutionContext = {
    userId: params.userId,
    clientDayIndex,
    activeSessionId: requestedSessionId,
    activeProgram: null,
    activeProgramLoaded: false,
    targetRoutineId: targetRoutine?.id ?? null,
    updatedWeeklySchedule: null,
    actionsTaken: [],
    clientActions: [],
    programMutated: false,
    syncFlags: { ...emptySyncFlags },
  };

  let aiReply: string | null = null;
  let finalInteractionId: string | null = null;
  let aiPowered = false;
  let usedModel = COACH_MODEL;

  if (env.GEMINI_API_KEY) {
    const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    const uploadedFileNames: string[] = [];

    try {
      const buildFallbackTranscriptPrompt = () => {
        if (orderedHistory.length === 0) return params.userMessage;
        const transcript = orderedHistory
          .slice(-8)
          .map((m) => `${m.sender === 'user' ? 'User' : 'Coach Bruno'}: ${m.message}`)
          .join('\n');
        return `Recent Conversation:\n${transcript}\n\nLatest User Message: ${params.userMessage}`;
      };

      const buildInputPayload = async (
        promptText: string,
      ): Promise<string | CoachInputBlock[]> => {
        if (!hasMedia) return promptText;

        const parts: CoachInputBlock[] = [{ type: 'text', text: promptText }];
        for (const att of attachments) {
          const lowerMime = att.mimeType.toLowerCase();
          if (
            att.kind === 'document' &&
            (lowerMime === 'text/plain' ||
              lowerMime === 'text/markdown' ||
              lowerMime === 'application/json')
          ) {
            const textContent = att.buffer.toString('utf8').slice(0, 60_000);
            parts.push({
              type: 'text',
              text: `[Attached File: ${att.fileName || 'document'}]\n${textContent}`,
            });
            continue;
          }

          if (
            (att.kind === 'image' ||
              att.kind === 'audio' ||
              att.kind === 'document') &&
            att.buffer.byteLength <= INLINE_IMAGE_MAX_BYTES
          ) {
            parts.push(
              att.kind === 'audio'
                ? {
                    type: 'audio',
                    data: att.buffer.toString('base64'),
                    mime_type: att.mimeType,
                  }
                : att.kind === 'document'
                  ? {
                      type: 'document',
                      data: att.buffer.toString('base64'),
                      mime_type: att.mimeType,
                    }
                  : {
                      type: 'image',
                      data: att.buffer.toString('base64'),
                      mime_type: att.mimeType,
                    },
            );
            continue;
          }

          const blob = new Blob([new Uint8Array(att.buffer)], {
            type: att.mimeType,
          });
          let uploaded = await withTimeout(
            ai.files.upload({
              file: blob,
              config: {
                mimeType: att.mimeType,
                ...(att.fileName ? { displayName: att.fileName } : {}),
              },
            }),
            COACH_MEDIA_CALL_TIMEOUT_MS,
            'Gemini file upload',
          );
          const uploadedName = uploaded.name;
          if (uploadedName) {
            uploadedFileNames.push(uploadedName);
          }

          if (att.kind === 'video' && uploadedName) {
            for (let poll = 0; poll < 15; poll++) {
              const stateStr = String(uploaded.state || '').toUpperCase();
              if (stateStr === 'ACTIVE') break;
              if (stateStr === 'FAILED') {
                throw new Error('Uploaded video processing failed in Gemini');
              }
              await new Promise((r) => setTimeout(r, 1200));
              uploaded = await ai.files.get({ name: uploadedName });
            }
          }

          if (!uploaded.uri) {
            throw new Error('Gemini file upload did not return a URI');
          }

          if (att.kind === 'video') {
            parts.push({
              type: 'video',
              uri: uploaded.uri,
              mime_type: uploaded.mimeType || att.mimeType,
            });
          } else if (att.kind === 'audio') {
            parts.push({
              type: 'audio',
              uri: uploaded.uri,
              mime_type: uploaded.mimeType || att.mimeType,
            });
          } else if (att.kind === 'document') {
            parts.push({
              type: 'document',
              uri: uploaded.uri,
              mime_type: uploaded.mimeType || att.mimeType,
            });
          } else {
            parts.push({
              type: 'image',
              uri: uploaded.uri,
              mime_type: uploaded.mimeType || att.mimeType,
            });
          }
        }
        return parts;
      };

      const callTimeoutMs = hasMedia
        ? COACH_MEDIA_CALL_TIMEOUT_MS
        : COACH_CALL_TIMEOUT_MS;
      const firstInput = await buildInputPayload(
        prevInteractionId ? params.userMessage : buildFallbackTranscriptPrompt(),
      );

      let interaction: GoogleGenAIInteraction;
      try {
        interaction = await withTimeout(
          ai.interactions.create({
            model: COACH_MODEL,
            system_instruction: systemInstruction,
            generation_config: COACH_GENERATION_CONFIG,
            tools: COACH_TOOLS,
            ...(prevInteractionId
              ? { previous_interaction_id: prevInteractionId }
              : {}),
            input: firstInput,
          }),
          callTimeoutMs,
          'Gemini interaction create',
        );
      } catch (err) {
        if (prevInteractionId) {
          const retryInput = await buildInputPayload(
            buildFallbackTranscriptPrompt(),
          );
          interaction = await withTimeout(
            ai.interactions.create({
              model: COACH_MODEL,
              system_instruction: systemInstruction,
              generation_config: COACH_GENERATION_CONFIG,
              tools: COACH_TOOLS,
              input: retryInput,
            }),
            callTimeoutMs,
            'Gemini interaction retry',
          );
        } else if (hasMedia) {
          usedModel = 'gemini-3.8-flash';
          interaction = await withTimeout(
            ai.interactions.create({
              model: usedModel,
              system_instruction: systemInstruction,
              generation_config: COACH_GENERATION_CONFIG,
              tools: COACH_TOOLS,
              input: firstInput,
            }),
            callTimeoutMs,
            'Gemini multimodal fallback model',
          );
        } else {
          throw err;
        }
      }

      // Multi-hop tool execution loop (up to 6 hops so compound requests like BMI + plan + diet succeed in 1 turn)
      for (let hop = 0; hop < 6; hop++) {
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
            model: usedModel,
            system_instruction: systemInstruction,
            generation_config: COACH_GENERATION_CONFIG,
            tools: COACH_TOOLS,
            previous_interaction_id: interaction.id,
            input: toolResults,
          }),
          callTimeoutMs,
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
    } finally {
      for (const name of uploadedFileNames) {
        await ai.files.delete({ name }).catch(() => {});
      }
    }
  }

  if (!aiReply) {
    if (hasMedia) {
      aiReply =
        'I received your media attachment, but live visual analysis requires the Gemini AI service to be active right now. Please try again in a moment.';
    } else {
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
  }

  const storedUserMessage =
    hasMedia && !params.userMessage.startsWith('[Attached')
      ? `[Attached ${attachments.map((a) => a.kind).join(', ')}] ${params.userMessage}`
      : params.userMessage;

  const now = new Date();
  const [savedUserMsg, savedBrunoMsg] = await db
    .insert(coachMessages)
    .values([
      {
        userId: params.userId,
        sessionId: chatSessionId,
        sender: 'user',
        message: storedUserMessage,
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
    model: aiPowered ? usedModel : 'rule-engine',
    actionsTaken: execCtx.actionsTaken,
    clientActions: execCtx.clientActions as AiClientAction[],
    syncFlags: execCtx.syncFlags,
    updatedProgram,
    updatedWeeklySchedule: execCtx.updatedWeeklySchedule,
  };
}
