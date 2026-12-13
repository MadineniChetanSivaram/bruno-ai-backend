import { and, desc, eq, ilike, isNull, or } from 'drizzle-orm';
import { db } from '../../db/connection.js';
import {
  bmiLogs,
  constraints,
  dietPlans,
  exercises,
  gymProfiles,
  notifications,
  programs,
  routineExercises,
  routines,
  sessionSets,
  users,
  workoutSessions,
} from '../../db/schema.js';
import {
  calculateStartingWeight,
  getSplitPlanForDays,
  isEquipmentAvailable,
  isSafeFromInjuries,
  parseUpperRepBound,
  roundToPlateIncrement,
} from '../../services/biomechanics.js';
import { getUserAnalyticsSnapshot } from '../analytics/analytics.routes.js';
import {
  createAndSendNotification,
  getNotificationPreferences,
  updateNotificationPreferences,
} from '../notifications/notifications.service.js';
import {
  computeMacroTargets,
  getOrCreateDietPlanForUser,
  type DietType,
} from '../nutrition/nutrition.service.js';
import { getRecoverySummaryForUser } from '../overload/overload.routes.js';
import {
  createCustomExerciseIfNeeded,
  type DaySplitKey,
  generateProgramForUser,
  getActiveProgramForUser,
  getUserActiveGymAndConstraints,
  hydrateProgram,
  type ProgramHydrated,
  setDayRoutineForUser,
} from '../programs/programs.service.js';

export type AiClientAction =
  | {
      type: 'navigate_tab';
      tab: 'today' | 'plan' | 'ai' | 'stats' | 'profile';
      profileSheet?: 'account' | 'bmi' | 'schedule' | 'injuries' | 'reminders' | 'units' | null;
    }
  | { type: 'set_theme'; mode: 'light' | 'dark' | 'toggle' }
  | { type: 'set_sound'; enabled: boolean }
  | { type: 'set_notif_sound'; enabled: boolean }
  | { type: 'set_unit'; unit: 'kg' | 'lbs' }
  | { type: 'notifications_ui'; mode: 'open_inbox' | 'close_inbox' | 'test_notification' }
  | { type: 'select_calendar_day'; day?: string; resetWeek?: boolean }
  | {
      type: 'workout_ui';
      mode:
        | 'start_workout'
        | 'open_exercises_list'
        | 'open_swap_modal'
        | 'open_add_exercise_modal'
        | 'open_split_picker';
      day?: string;
      exerciseName?: string;
    }
  | {
      type: 'complete_workout';
      date?: string;
      rpe?: number;
      jointSoreness?: 'none' | 'mild' | 'moderate' | 'severe';
      triggerCelebration?: boolean;
    }
  | {
      type: 'plan_ui';
      mode: 'share_plan' | 'open_day_modal' | 'open_exercise_library';
      day?: string;
    }
  | {
      type: 'stats_ui';
      split?: 'push' | 'pull' | 'legs';
      muscle?: string;
      weekMode?: 'this_week' | 'all_week';
      day?: string;
    }
  | {
      type: 'account_ui';
      mode:
        | 'open_login'
        | 'open_register'
        | 'upload_photo_gallery'
        | 'upload_photo_camera'
        | 'sync_now'
        | 'logout'
        | 'open_onboarding';
    }
  | {
      type: 'coach_ui';
      mode:
        | 'new_chat'
        | 'open_history'
        | 'clear_history'
        | 'open_camera'
        | 'open_photos'
        | 'open_files'
        | 'start_voice_note';
    };

export const VALID_JOINTS = new Set([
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

const VALID_GOALS = new Set(['strength', 'muscle', 'fitness', 'recomp']);
const VALID_EXPERIENCE = new Set(['beginner', 'intermediate', 'advanced']);
const VALID_DIET_TYPES = new Set(['non_veg', 'eggetarian', 'veg', 'vegan']);
const VALID_SCHEDULE_VALUES = new Set([
  'push',
  'pull',
  'legs',
  'upper',
  'lower',
  'full_body',
  'core',
  'rest',
]);

const DAY_INDEX_MAP: Record<string, number> = {
  '0': 0,
  mon: 0,
  monday: 0,
  '1': 1,
  tue: 1,
  tues: 1,
  tuesday: 1,
  '2': 2,
  wed: 2,
  wednesday: 2,
  '3': 3,
  thu: 3,
  thur: 3,
  thurs: 3,
  thursday: 3,
  '4': 4,
  fri: 4,
  friday: 4,
  '5': 5,
  sat: 5,
  saturday: 5,
  '6': 6,
  sun: 6,
  sunday: 6,
};

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export interface CoachSyncFlags {
  programUpdated: boolean;
  profileUpdated: boolean;
  scheduleUpdated: boolean;
  constraintsUpdated: boolean;
  gymUpdated: boolean;
  dietUpdated: boolean;
  bmiUpdated: boolean;
  notificationsUpdated: boolean;
}

export interface CoachExecutionContext {
  userId: string;
  clientDayIndex: number;
  activeSessionId?: string | null;
  activeProgram: ProgramHydrated | null;
  activeProgramLoaded: boolean;
  targetRoutineId: string | null;
  updatedWeeklySchedule: Record<number, string> | null;
  actionsTaken: string[];
  clientActions: AiClientAction[];
  programMutated: boolean;
  syncFlags: CoachSyncFlags;
}

export const COACH_TOOLS = [
  {
    type: 'function' as const,
    name: 'get_swap_alternatives',
    description:
      'Find up to 3 biomechanically matched, equipment-compatible, injury-safe exercise alternatives for a prescribed exercise.',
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
      'Replace an exercise in the workout routine with an injury-safe, gym-compatible alternative.',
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
        routineQuery: {
          type: 'string',
          description: 'Optional routine/split name (e.g. "Push", "Legs", "Upper"). Defaults to current/next routine.',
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
      'Add an exercise from the catalog (or custom if missing) to a workout routine.',
    parameters: {
      type: 'object',
      properties: {
        exerciseQuery: {
          type: 'string',
          description: 'Name or keyword of the exercise to add (e.g. "face pull", "cable fly").',
        },
        routineQuery: {
          type: 'string',
          description: 'Optional routine/split name (e.g. "Push", "Upper"). Defaults to active/next routine.',
        },
        targetSets: {
          type: 'integer',
          description: 'Number of sets (default 3).',
        },
        targetReps: {
          type: 'string',
          description: 'Rep range string (e.g. "10 - 12").',
        },
        targetWeightKg: {
          type: 'number',
          description: 'Optional starting weight in kg.',
        },
      },
      required: ['exerciseQuery'],
    },
  },
  {
    type: 'function' as const,
    name: 'update_routine_exercise',
    description:
      'Update sets, reps, weight (kg or lbs), RPE, or completion status for an exercise in a workout routine.',
    parameters: {
      type: 'object',
      properties: {
        exerciseName: {
          type: 'string',
          description: 'Name or keyword of the exercise inside the routine.',
        },
        routineQuery: {
          type: 'string',
          description: 'Optional routine/split name if editing a specific day.',
        },
        targetSets: {
          type: 'integer',
          description: 'New number of sets (1-12).',
        },
        targetReps: {
          type: 'string',
          description: 'New rep range (e.g. "5", "8 - 10", "12 - 15").',
        },
        targetWeight: {
          type: 'number',
          description: 'New target weight value.',
        },
        weightUnit: {
          type: 'string',
          enum: ['kg', 'lbs'],
          description: 'Unit of targetWeight (defaults to user preference unit).',
        },
        targetRpe: {
          type: 'number',
          description: 'Target RPE (5-10).',
        },
        isCompleted: {
          type: 'boolean',
          description: 'Set completion status of this exercise.',
        },
      },
      required: ['exerciseName'],
    },
  },
  {
    type: 'function' as const,
    name: 'remove_exercise_from_routine',
    description: 'Remove an exercise from the active or specified workout routine.',
    parameters: {
      type: 'object',
      properties: {
        exerciseName: {
          type: 'string',
          description: 'Name or keyword of the exercise to remove.',
        },
        routineQuery: {
          type: 'string',
          description: 'Optional routine/split name if targeting a specific day.',
        },
      },
      required: ['exerciseName'],
    },
  },
  {
    type: 'function' as const,
    name: 'regenerate_workout_program',
    description:
      'Change the user training plan/program: updates training goal, experience level, training days/week (3-6), session duration, or gym, and rebuilds a fresh periodized workout program and weekly schedule.',
    parameters: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          enum: ['strength', 'muscle', 'fitness', 'recomp'],
          description: 'Training goal.',
        },
        experienceLevel: {
          type: 'string',
          enum: ['beginner', 'intermediate', 'advanced'],
          description: 'Experience level.',
        },
        daysPerWeek: {
          type: 'integer',
          description: 'Training days per week (3 to 6).',
        },
        sessionDurationMinutes: {
          type: 'integer',
          description: 'Session duration in minutes (e.g. 30, 45, 60, 75, 90).',
        },
        durationWeeks: {
          type: 'integer',
          description: 'Program duration in weeks (1 to 12, default 6).',
        },
        programName: {
          type: 'string',
          description: 'Optional custom program title.',
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'update_weekly_schedule',
    description:
      'Modify which workout split (push, pull, legs, upper, lower, full_body, rest) runs on Monday-Sunday.',
    parameters: {
      type: 'object',
      properties: {
        dayUpdates: {
          type: 'object',
          description:
            'Map of day names ("monday".."sunday" or "0".."6") to split keys ("push", "pull", "legs", "upper", "lower", "full_body", "rest").',
        },
      },
      required: ['dayUpdates'],
    },
  },
  {
    type: 'function' as const,
    name: 'calculate_and_log_bmi',
    description:
      'Calculate BMI, BMI category, healthy weight range, and recommended calorie/protein/water targets from weight & height (metric kg/cm or imperial lbs/ft/in). Saves to BMI log & profile by default.',
    parameters: {
      type: 'object',
      properties: {
        weightKg: {
          type: 'number',
          description: 'Bodyweight in kilograms.',
        },
        weightLbs: {
          type: 'number',
          description: 'Bodyweight in pounds (if user gave lbs).',
        },
        heightCm: {
          type: 'number',
          description: 'Height in centimeters.',
        },
        heightFeet: {
          type: 'number',
          description: 'Height feet component (when imperial).',
        },
        heightInches: {
          type: 'number',
          description: 'Height inches component (when imperial).',
        },
        saveLog: {
          type: 'boolean',
          description: 'Whether to save this measurement into BMI history & user profile (default true).',
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'get_weight_and_bmi_analysis',
    description:
      'Perform deep weight analysis: bodyweight & BMI trend over logged history, daily calorie/protein needs, lifting tonnage, top exercise PRs & estimated 1RMs, readiness score, and weight progression insights.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    type: 'function' as const,
    name: 'get_overload_recommendations',
    description:
      'Inspect recent logged sets and prescribe exact next-session lifting weight/rep targets for the routine.',
    parameters: {
      type: 'object',
      properties: {
        routineQuery: {
          type: 'string',
          description: 'Optional routine name filter.',
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'update_joint_constraint',
    description:
      'Add or remove a joint protection rule when the user mentions joint pain, injury, or recovery.',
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
  {
    type: 'function' as const,
    name: 'update_diet_plan',
    description:
      'View, update, or regenerate the user nutrition/diet plan (veg, vegan, eggetarian, non_veg, meals per day, allergies) calibrated to weight & goal.',
    parameters: {
      type: 'object',
      properties: {
        dietType: {
          type: 'string',
          enum: ['non_veg', 'eggetarian', 'veg', 'vegan'],
          description: 'Preferred diet category.',
        },
        mealsPerDay: {
          type: 'integer',
          description: 'Number of meals per day (2 to 6).',
        },
        allergies: {
          type: 'string',
          description: 'Comma-separated allergies or food exclusions (e.g. "peanuts, dairy").',
        },
        forceRegenerate: {
          type: 'boolean',
          description: 'Generate fresh meals (default true when preferences change).',
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'update_user_profile',
    description:
      'Update user preferences such as display name, weight unit (kg/lbs), sound effects, goal, or experience level without forcing full program regeneration unless requested.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'User display name.' },
        unit: { type: 'string', enum: ['kg', 'lbs'], description: 'Preferred weight unit.' },
        soundEnabled: { type: 'boolean', description: 'Enable or mute UI/AI sounds.' },
        goal: {
          type: 'string',
          enum: ['strength', 'muscle', 'fitness', 'recomp'],
        },
        experienceLevel: {
          type: 'string',
          enum: ['beginner', 'intermediate', 'advanced'],
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'manage_gym_profile',
    description:
      'List gym profiles, switch the active default gym (e.g. home vs commercial gym), or update available gym equipment.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'switch', 'update_equipment'],
          description: 'Action to perform.',
        },
        gymQuery: {
          type: 'string',
          description: 'Name or type keyword ("commercial", "home", "apartment") when switching or updating.',
        },
        maxDumbbellWeightKg: { type: 'number' },
        hasBarbell: { type: 'boolean' },
        hasSquatRack: { type: 'boolean' },
        hasCableStack: { type: 'boolean' },
        hasSmithMachine: { type: 'boolean' },
        hasPullupBar: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    type: 'function' as const,
    name: 'manage_notifications',
    description:
      'Inspect or update notification & reminder preferences, schedule reminder time, mark notifications read, or send a custom reminder notification.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['get_settings', 'update_settings', 'send_notification', 'mark_all_read'],
        },
        pushEnabled: { type: 'boolean' },
        workoutReminders: { type: 'boolean' },
        dietReminders: { type: 'boolean' },
        coachUpdates: { type: 'boolean' },
        reminderHour: { type: 'integer', description: 'Hour 0-23' },
        reminderMinute: { type: 'integer', description: 'Minute 0-59' },
        timezone: { type: 'string' },
        title: { type: 'string', description: 'Notification title for send_notification' },
        body: { type: 'string', description: 'Notification message body for send_notification' },
      },
      required: ['action'],
    },
  },
  {
    type: 'function' as const,
    name: 'set_day_workout_routine',
    description:
      'Set or change the workout routine for today (or any weekday Mon-Sun) to a split like push, pull, legs, upper, lower, full_body, core, or rest. Updates both the weekly calendar schedule and replaces/builds clean matching exercises in the active program so Today Training immediately reflects the new routine.',
    parameters: {
      type: 'object',
      properties: {
        day: {
          type: 'string',
          description:
            'Target day: "today", "tomorrow", or weekday name ("monday".."sunday"). Defaults to "today".',
        },
        splitType: {
          type: 'string',
          enum: ['push', 'pull', 'legs', 'upper', 'lower', 'full_body', 'core', 'rest'],
          description: 'Desired workout split or "rest".',
        },
        customTitle: {
          type: 'string',
          description: 'Optional display title (e.g. "Pull Day - Back & Biceps Strength").',
        },
        exerciseQueries: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of specific exercise names the user requested for this session.',
        },
      },
      required: ['splitType'],
    },
  },
  {
    type: 'function' as const,
    name: 'get_program_overview',
    description:
      'Inspect the full active training program, weekly Mon-Sun schedule, and routines with exercises/sets/reps/weights.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    type: 'function' as const,
    name: 'complete_workout_session',
    description:
      'Complete or finish a workout session (marking all exercises completed, logging sets & volume in the database, updating calendar consistency, and showing the completion celebration) for today, yesterday, or a YYYY-MM-DD date.',
    parameters: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description:
            'Optional date: "today" (default), "yesterday", weekday name ("monday".."sunday"), or "YYYY-MM-DD".',
        },
        routineQuery: {
          type: 'string',
          description: 'Optional split/routine name (e.g. "Push", "Pull", "Legs").',
        },
        rpe: {
          type: 'number',
          description: 'Session RPE from 1 to 10 (default 8).',
        },
        jointSoreness: {
          type: 'string',
          enum: ['none', 'mild', 'moderate', 'severe'],
          description: 'Joint soreness reported after workout (default "none").',
        },
        triggerCelebration: {
          type: 'boolean',
          description: 'Whether to show the workout celebration modal (default true).',
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'control_app_ui',
    description:
      'Control ANY UI button, screen, modal, sheet, toggle, calendar day, workout launch, stats filter, account action, share sheet, camera/media picker, or chat action inside the mobile app.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'navigate_tab',
            'set_theme',
            'set_sound',
            'set_notif_sound',
            'set_unit',
            'notifications_ui',
            'select_calendar_day',
            'workout_ui',
            'plan_ui',
            'stats_ui',
            'account_ui',
            'coach_ui',
          ],
          description: 'Category of UI button/action to perform in the app.',
        },
        tab: {
          type: 'string',
          enum: ['today', 'plan', 'ai', 'stats', 'profile'],
          description: 'Target tab for navigate_tab.',
        },
        profileSheet: {
          type: 'string',
          enum: ['account', 'bmi', 'schedule', 'injuries', 'reminders', 'units'],
          description: 'Optional Profile bottom sheet to open when navigating to profile.',
        },
        themeMode: {
          type: 'string',
          enum: ['light', 'dark', 'toggle'],
          description: 'Theme mode for set_theme.',
        },
        enabled: {
          type: 'boolean',
          description: 'Boolean toggle value for set_sound or set_notif_sound.',
        },
        unit: {
          type: 'string',
          enum: ['kg', 'lbs'],
          description: 'Weight unit for set_unit.',
        },
        mode: {
          type: 'string',
          description:
            'Sub-mode depending on action: notifications_ui(open_inbox|close_inbox|test_notification), workout_ui(start_workout|open_exercises_list|open_swap_modal|open_add_exercise_modal|open_split_picker), plan_ui(share_plan|open_day_modal|open_exercise_library), account_ui(open_login|open_register|upload_photo_gallery|upload_photo_camera|sync_now|logout|open_onboarding), coach_ui(new_chat|open_history|clear_history|open_camera|open_photos|open_files|start_voice_note).',
        },
        day: {
          type: 'string',
          description:
            'Day filter or date: "today", "yesterday", "tomorrow", "monday".."sunday", or "YYYY-MM-DD".',
        },
        resetWeek: {
          type: 'boolean',
          description: 'Reset Home calendar back to current week ("Back to Today").',
        },
        exerciseName: {
          type: 'string',
          description: 'Exercise name for workout_ui start_workout or open_swap_modal.',
        },
        split: {
          type: 'string',
          enum: ['push', 'pull', 'legs'],
          description: 'Split filter for stats_ui.',
        },
        muscle: {
          type: 'string',
          description:
            'Muscle group filter for stats_ui (chest, lats, shoulders, biceps, triceps, traps, forearms, abs, quads, hamstrings, glutes, calves, or "all").',
        },
        weekMode: {
          type: 'string',
          enum: ['this_week', 'all_week'],
          description: 'Time filter for stats_ui.',
        },
      },
      required: ['action'],
    },
  },
];

export function computeBmiCategory(bmi: number): 'underweight' | 'normal' | 'overweight' | 'obese' {
  if (bmi < 18.5) return 'underweight';
  if (bmi <= 24.9) return 'normal';
  if (bmi <= 29.9) return 'overweight';
  return 'obese';
}

function toKg(weight: number, unit: 'kg' | 'lbs'): number {
  return unit === 'lbs' ? Number((weight / 2.20462).toFixed(1)) : Number(weight.toFixed(1));
}

async function resolveTargetRoutine(
  ctx: CoachExecutionContext,
  routineQuery?: string,
) {
  if (!ctx.activeProgramLoaded) {
    ctx.activeProgram = await getActiveProgramForUser(ctx.userId);
    ctx.activeProgramLoaded = true;
  }
  if (!ctx.activeProgram) return null;

  if (routineQuery && routineQuery.trim()) {
    const q = routineQuery.trim().toLowerCase();
    const matched =
      ctx.activeProgram.sessions.find(
        (s) =>
          !s.isCompleted &&
          (s.splitName.toLowerCase().includes(q) || s.routineKey.toLowerCase().includes(q)),
      ) ||
      ctx.activeProgram.sessions.find(
        (s) =>
          s.splitName.toLowerCase().includes(q) || s.routineKey.toLowerCase().includes(q),
      );
    if (matched) return matched;
  }

  if (ctx.targetRoutineId) {
    const explicit = ctx.activeProgram.sessions.find((s) => s.id === ctx.targetRoutineId);
    if (explicit) return explicit;
  }

  return (
    ctx.activeProgram.sessions.find((s) => !s.isCompleted) ||
    ctx.activeProgram.sessions[0] ||
    null
  );
}

async function findRoutineAndExercise(
  ctx: CoachExecutionContext,
  exerciseQuery: string,
  routineQuery?: string,
) {
  const preferred = await resolveTargetRoutine(ctx, routineQuery);
  if (!preferred || !ctx.activeProgram) {
    return { routine: null, target: null };
  }

  const q = exerciseQuery.toLowerCase().trim();
  const matchExercise = (s: NonNullable<typeof preferred>) =>
    s.exercises.find(
      (e) => e.name.toLowerCase().includes(q) || q.includes(e.name.toLowerCase()),
    ) || null;

  const directMatch = matchExercise(preferred);
  if (directMatch || routineQuery?.trim()) {
    return { routine: preferred, target: directMatch };
  }

  // Fallback across uncompleted sessions in active program if not found in preferred routine
  const ordered = [
    ...ctx.activeProgram.sessions.filter((s) => !s.isCompleted && s.id !== preferred.id),
    ...ctx.activeProgram.sessions.filter((s) => s.isCompleted && s.id !== preferred.id),
  ];
  for (const sess of ordered) {
    const found = matchExercise(sess);
    if (found) {
      return { routine: sess, target: found };
    }
  }

  return { routine: preferred, target: null };
}

export async function executeCoachTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: CoachExecutionContext,
): Promise<Record<string, unknown>> {
  const { gym, activeJoints } = await getUserActiveGymAndConstraints(ctx.userId);
  const [userRow] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, ctx.userId), isNull(users.deletedAt)))
    .limit(1);

  if (toolName === 'get_swap_alternatives') {
    const query = String(args.exerciseName || '').toLowerCase().trim();
    const routine = await resolveTargetRoutine(ctx);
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
    const routineQuery = typeof args.routineQuery === 'string' ? args.routineQuery : undefined;
    const applyToProgram = args.applyToProgram !== false;

    const { routine, target } = await findRoutineAndExercise(ctx, currQuery, routineQuery);
    if (!routine) return { error: 'No active routine found to swap.' };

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
    ctx.syncFlags.programUpdated = true;
    ctx.activeProgramLoaded = false;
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
    const routineQuery = typeof args.routineQuery === 'string' ? args.routineQuery : undefined;
    const routine = await resolveTargetRoutine(ctx, routineQuery);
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
      ) ||
      matches[0] ||
      (await createCustomExerciseIfNeeded({
        userId: ctx.userId,
        name: query,
      }));

    const startWeight =
      typeof args.targetWeightKg === 'number' && args.targetWeightKg > 0
        ? roundToPlateIncrement(args.targetWeightKg)
        : calculateStartingWeight(
            safeMatch,
            gym,
            userRow?.goal || 'strength',
            userRow?.experienceLevel || 'intermediate',
          );
    const sets = Number(args.targetSets) > 0 ? Math.min(12, Math.round(Number(args.targetSets))) : safeMatch.defaultSets;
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
    ctx.syncFlags.programUpdated = true;
    ctx.activeProgramLoaded = false;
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

  if (toolName === 'update_routine_exercise') {
    const query = String(args.exerciseName || '').toLowerCase().trim();
    const routineQuery = typeof args.routineQuery === 'string' ? args.routineQuery : undefined;
    const { routine, target } = await findRoutineAndExercise(ctx, query, routineQuery);
    if (!routine) return { error: 'No active routine found.' };

    if (!target) {
      return {
        error: `Could not find "${args.exerciseName}" in ${routine.splitName}. Available: ${routine.exercises.map((e) => e.name).join(', ')}`,
      };
    }

    const updates: Partial<typeof routineExercises.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (typeof args.targetSets === 'number' && args.targetSets >= 1 && args.targetSets <= 12) {
      updates.targetSets = Math.round(args.targetSets);
    }
    if (typeof args.targetReps === 'string' && args.targetReps.trim()) {
      updates.targetReps = args.targetReps.trim().slice(0, 32);
    }
    if (typeof args.targetWeight === 'number' && args.targetWeight >= 0 && args.targetWeight <= 500) {
      const unit: 'kg' | 'lbs' =
        args.weightUnit === 'lbs' || args.weightUnit === 'kg'
          ? args.weightUnit
          : userRow?.unit === 'lbs'
            ? 'lbs'
            : 'kg';
      updates.targetWeightKg = roundToPlateIncrement(toKg(args.targetWeight, unit));
    }
    if (typeof args.targetRpe === 'number' && args.targetRpe >= 5 && args.targetRpe <= 10) {
      updates.targetRpe = Number(args.targetRpe.toFixed(1));
    }
    if (typeof args.isCompleted === 'boolean') {
      updates.isCompleted = args.isCompleted;
    }

    const [updatedRx] = await db
      .update(routineExercises)
      .set(updates)
      .where(and(eq(routineExercises.id, target.id), eq(routineExercises.userId, ctx.userId)))
      .returning();

    ctx.programMutated = true;
    ctx.syncFlags.programUpdated = true;
    ctx.activeProgramLoaded = false;
    ctx.actionsTaken.push(
      `Updated ${target.name} (${updatedRx?.targetSets ?? target.targetSets}×${updatedRx?.targetReps ?? target.targetReps} @ ${updatedRx?.targetWeightKg ?? target.targetWeightKg}kg)`,
    );

    return {
      success: true,
      routineName: routine.splitName,
      exercise: target.name,
      targetSets: updatedRx?.targetSets ?? target.targetSets,
      targetReps: updatedRx?.targetReps ?? target.targetReps,
      targetWeightKg: updatedRx?.targetWeightKg ?? target.targetWeightKg,
      targetRpe: updatedRx?.targetRpe ?? target.targetRpe,
      isCompleted: updatedRx?.isCompleted ?? target.isCompleted,
    };
  }

  if (toolName === 'remove_exercise_from_routine') {
    const query = String(args.exerciseName || '').toLowerCase().trim();
    const routineQuery = typeof args.routineQuery === 'string' ? args.routineQuery : undefined;
    const { routine, target } = await findRoutineAndExercise(ctx, query, routineQuery);
    if (!routine) return { error: 'No active routine found.' };

    if (!target) {
      return {
        error: `Could not find "${args.exerciseName}" in ${routine.splitName}.`,
      };
    }

    await db
      .delete(routineExercises)
      .where(and(eq(routineExercises.id, target.id), eq(routineExercises.userId, ctx.userId)));

    ctx.programMutated = true;
    ctx.syncFlags.programUpdated = true;
    ctx.activeProgramLoaded = false;
    ctx.actionsTaken.push(`Removed ${target.name} from ${routine.splitName}`);

    return {
      success: true,
      removed: target.name,
      routineName: routine.splitName,
    };
  }

  if (toolName === 'regenerate_workout_program') {
    const goal =
      typeof args.goal === 'string' && VALID_GOALS.has(args.goal)
        ? (args.goal as 'strength' | 'muscle' | 'fitness' | 'recomp')
        : undefined;
    const experienceLevel =
      typeof args.experienceLevel === 'string' && VALID_EXPERIENCE.has(args.experienceLevel)
        ? (args.experienceLevel as 'beginner' | 'intermediate' | 'advanced')
        : undefined;
    const daysPerWeek =
      typeof args.daysPerWeek === 'number'
        ? Math.min(6, Math.max(3, Math.round(args.daysPerWeek)))
        : undefined;
    const sessionDurationMinutes =
      typeof args.sessionDurationMinutes === 'number'
        ? Math.min(120, Math.max(20, Math.round(args.sessionDurationMinutes)))
        : undefined;
    const durationWeeks =
      typeof args.durationWeeks === 'number'
        ? Math.min(12, Math.max(1, Math.round(args.durationWeeks)))
        : undefined;
    const name = typeof args.programName === 'string' ? args.programName.trim() : undefined;

    const effectiveDays = daysPerWeek ?? userRow?.daysPerWeek ?? 4;
    const { splitType, weeklySchedule } = getSplitPlanForDays(effectiveDays);

    await db
      .update(users)
      .set({
        ...(goal ? { goal } : {}),
        ...(experienceLevel ? { experienceLevel } : {}),
        ...(daysPerWeek ? { daysPerWeek } : {}),
        ...(sessionDurationMinutes ? { sessionDurationMinutes } : {}),
        weeklySchedule,
        updatedAt: new Date(),
      })
      .where(eq(users.id, ctx.userId));

    const program = await generateProgramForUser({
      userId: ctx.userId,
      goal,
      experienceLevel,
      daysPerWeek: effectiveDays,
      sessionDurationMinutes,
      durationWeeks,
      name,
    });

    if (!program) return { error: 'Failed to generate new workout program.' };

    ctx.activeProgram = program;
    ctx.activeProgramLoaded = true;
    ctx.programMutated = true;
    ctx.updatedWeeklySchedule = weeklySchedule;
    ctx.syncFlags.programUpdated = true;
    ctx.syncFlags.profileUpdated = true;
    ctx.syncFlags.scheduleUpdated = true;
    ctx.syncFlags.notificationsUpdated = true;
    ctx.actionsTaken.push(
      `Rebuilt ${program.splitType} plan (${program.goal}, ${effectiveDays}d/wk)`,
    );
    void createAndSendNotification({
      userId: ctx.userId,
      type: 'workout_reminder',
      title: `New Plan: ${program.name}`,
      body: `Coach Bruno generated a ${effectiveDays}-day ${program.splitType} plan for your ${program.goal} goal.`,
      data: { screen: 'plan' },
    });

    return {
      success: true,
      programName: program.name,
      splitType: program.splitType,
      goal: program.goal,
      daysPerWeek: effectiveDays,
      totalWeeks: program.totalWeeks,
      weeklySchedule,
      sampleSplits: program.sessions.slice(0, effectiveDays).map((s) => ({
        splitName: s.splitName,
        exercisesCount: s.exercises.length,
        exercises: s.exercises.map((e) => e.name),
      })),
    };
  }

  if (toolName === 'set_day_workout_routine') {
    const rawDay = String(args.day || 'today').trim().toLowerCase();
    const dayIdx =
      rawDay === 'today'
        ? ctx.clientDayIndex
        : rawDay === 'tomorrow'
          ? (ctx.clientDayIndex + 1) % 7
          : DAY_INDEX_MAP[rawDay];

    if (dayIdx === undefined) {
      return { error: `Invalid day "${args.day}". Use "today" or Monday-Sunday.` };
    }

    const splitType = String(args.splitType || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '_');
    if (!VALID_SCHEDULE_VALUES.has(splitType)) {
      return {
        error: `Invalid splitType "${args.splitType}". Choose push, pull, legs, upper, lower, full_body, core, or rest.`,
      };
    }

    const exerciseQueries = Array.isArray(args.exerciseQueries)
      ? args.exerciseQueries.map((q) => String(q))
      : undefined;

    const result = await setDayRoutineForUser({
      userId: ctx.userId,
      dayIndex: dayIdx,
      splitType: splitType as DaySplitKey,
      customTitle: typeof args.customTitle === 'string' ? args.customTitle : undefined,
      exerciseQueries,
    });

    if (result.routineId) {
      ctx.targetRoutineId = result.routineId;
    }
    ctx.activeProgram = result.program;
    ctx.activeProgramLoaded = true;
    ctx.programMutated = true;
    ctx.updatedWeeklySchedule = result.weeklySchedule;
    ctx.syncFlags.programUpdated = true;
    ctx.syncFlags.scheduleUpdated = true;
    ctx.syncFlags.profileUpdated = true;
    ctx.syncFlags.notificationsUpdated = true;
    ctx.actionsTaken.push(`Set ${DAY_NAMES[dayIdx]} → ${result.routineName}`);
    void createAndSendNotification({
      userId: ctx.userId,
      type: 'workout_reminder',
      title: `${DAY_NAMES[dayIdx]} Routine Updated`,
      body: `Coach Bruno updated ${DAY_NAMES[dayIdx]} to ${result.routineName}.`,
      data: { screen: 'today' },
    });

    return {
      success: true,
      day: DAY_NAMES[dayIdx],
      dayIndex: dayIdx,
      splitType,
      routineName: result.routineName,
      exercises: result.exercises,
      updatedSchedule: result.weeklySchedule,
    };
  }

  if (toolName === 'update_weekly_schedule') {
    const rawMap =
      args.dayUpdates && typeof args.dayUpdates === 'object'
        ? (args.dayUpdates as Record<string, unknown>)
        : {};

    const currentSchedule: Record<number, string> = {
      0: 'push',
      1: 'rest',
      2: 'pull',
      3: 'rest',
      4: 'legs',
      5: 'rest',
      6: 'rest',
      ...((userRow?.weeklySchedule as Record<number, string>) || {}),
    };

    const appliedChanges: string[] = [];
    for (const [rawDay, rawSplit] of Object.entries(rawMap)) {
      const lowerDay = rawDay.trim().toLowerCase();
      const idx =
        lowerDay === 'today'
          ? ctx.clientDayIndex
          : lowerDay === 'tomorrow'
            ? (ctx.clientDayIndex + 1) % 7
            : DAY_INDEX_MAP[lowerDay];
      const split = String(rawSplit || '').trim().toLowerCase().replace(/\s+/g, '_');
      if (idx !== undefined && VALID_SCHEDULE_VALUES.has(split)) {
        currentSchedule[idx] = split;
        appliedChanges.push(`${DAY_NAMES[idx]}=${split}`);
      }
    }

    if (appliedChanges.length === 0) {
      return {
        error: 'Provide valid day names ("today", Monday-Sunday) mapped to push/pull/legs/upper/lower/full_body/core/rest.',
      };
    }

    await db
      .update(users)
      .set({ weeklySchedule: currentSchedule, updatedAt: new Date() })
      .where(eq(users.id, ctx.userId));

    ctx.updatedWeeklySchedule = currentSchedule;
    ctx.syncFlags.scheduleUpdated = true;
    ctx.syncFlags.profileUpdated = true;
    ctx.syncFlags.notificationsUpdated = true;
    ctx.actionsTaken.push(`Updated schedule (${appliedChanges.join(', ')})`);
    void createAndSendNotification({
      userId: ctx.userId,
      type: 'workout_reminder',
      title: 'Weekly Schedule Updated',
      body: `Updated splits: ${appliedChanges.join(', ')}.`,
      data: { screen: 'plan' },
    });

    return {
      success: true,
      updatedSchedule: currentSchedule,
      changes: appliedChanges,
    };
  }

  if (toolName === 'calculate_and_log_bmi') {
    let weightKg: number | null =
      typeof args.weightKg === 'number' && args.weightKg > 0 ? args.weightKg : null;
    const weightLbs =
      typeof args.weightLbs === 'number' && args.weightLbs > 0 ? args.weightLbs : null;
    if (!weightKg && weightLbs) {
      weightKg = Number((weightLbs / 2.20462).toFixed(1));
    }

    let heightCm: number | null =
      typeof args.heightCm === 'number' && args.heightCm > 0 ? args.heightCm : null;
    const feet = typeof args.heightFeet === 'number' ? args.heightFeet : 0;
    const inches = typeof args.heightInches === 'number' ? args.heightInches : 0;
    if (!heightCm && (feet > 0 || inches > 0)) {
      heightCm = Number(((feet * 12 + inches) * 2.54).toFixed(1));
    }

    if (!weightKg && userRow?.weightKg) weightKg = userRow.weightKg;
    if (!heightCm && userRow?.heightCm) heightCm = userRow.heightCm;

    if (!weightKg || !heightCm || weightKg > 400 || heightCm > 300) {
      return {
        error: 'Need valid weight (e.g. weightKg or weightLbs) and height (e.g. heightCm or heightFeet/heightInches).',
      };
    }

    const heightM = heightCm / 100;
    const bmi = Number((weightKg / (heightM * heightM)).toFixed(1));
    const category = computeBmiCategory(bmi);
    const healthyMinKg = Number((18.5 * heightM * heightM).toFixed(1));
    const healthyMaxKg = Number((24.9 * heightM * heightM).toFixed(1));
    const preferredUnit: 'kg' | 'lbs' =
      weightLbs && !args.weightKg
        ? 'lbs'
        : userRow?.unit === 'lbs'
          ? 'lbs'
          : 'kg';

    const saveLog = args.saveLog !== false;
    if (saveLog) {
      await db.insert(bmiLogs).values({
        userId: ctx.userId,
        weightKg,
        heightCm,
        bmi,
        category,
        unit: preferredUnit,
      });

      await db
        .update(users)
        .set({ weightKg, heightCm, updatedAt: new Date() })
        .where(eq(users.id, ctx.userId));

      ctx.syncFlags.bmiUpdated = true;
      ctx.syncFlags.profileUpdated = true;
      ctx.actionsTaken.push(`Logged BMI ${bmi} (${weightKg} kg, ${heightCm} cm)`);

      const [existingDiet] = await db
        .select({ id: dietPlans.id })
        .from(dietPlans)
        .where(eq(dietPlans.userId, ctx.userId))
        .limit(1);
      if (existingDiet) {
        await getOrCreateDietPlanForUser(ctx.userId, { forceRegenerate: true });
        ctx.syncFlags.dietUpdated = true;
      }
    }

    const macros = computeMacroTargets({
      bmiWeightKg: weightKg,
      profileWeightKg: userRow?.weightKg,
      bmi,
      goal: userRow?.goal,
      daysPerWeek: userRow?.daysPerWeek,
    });

    return {
      success: true,
      saved: saveLog,
      weightKg,
      weightLbs: Math.round(weightKg * 2.20462),
      heightCm,
      bmi,
      category,
      healthyWeightRangeKg: `${healthyMinKg} - ${healthyMaxKg} kg`,
      healthyWeightRangeLbs: `${Math.round(healthyMinKg * 2.20462)} - ${Math.round(healthyMaxKg * 2.20462)} lbs`,
      recommendedDailyTargets: macros,
    };
  }

  if (toolName === 'get_weight_and_bmi_analysis') {
    const [bmiHistory, analytics, recovery, setsRows, dietRows] = await Promise.all([
      db
        .select()
        .from(bmiLogs)
        .where(eq(bmiLogs.userId, ctx.userId))
        .orderBy(desc(bmiLogs.loggedAt))
        .limit(15),
      getUserAnalyticsSnapshot(ctx.userId),
      getRecoverySummaryForUser(ctx.userId),
      db
        .select({
          exerciseName: sessionSets.exerciseName,
          primaryMuscle: sessionSets.primaryMuscleGroup,
          weightKg: sessionSets.weightKg,
          reps: sessionSets.reps,
          rpe: sessionSets.rpe,
          completedAt: sessionSets.completedAt,
        })
        .from(sessionSets)
        .innerJoin(workoutSessions, eq(sessionSets.sessionId, workoutSessions.id))
        .where(eq(workoutSessions.userId, ctx.userId))
        .orderBy(desc(sessionSets.completedAt))
        .limit(80),
      db.select().from(dietPlans).where(eq(dietPlans.userId, ctx.userId)).limit(1),
    ]);

    const latestBmi = bmiHistory[0] ?? null;
    const oldestBmi = bmiHistory.length > 1 ? bmiHistory[bmiHistory.length - 1] : null;
    const weightDeltaKg =
      latestBmi && oldestBmi
        ? Number((latestBmi.weightKg - oldestBmi.weightKg).toFixed(1))
        : null;

    const currentWeightKg = latestBmi?.weightKg ?? userRow?.weightKg ?? null;
    const currentHeightCm = latestBmi?.heightCm ?? userRow?.heightCm ?? null;
    let healthyRangeKg: string | null = null;
    if (currentHeightCm) {
      const hM = currentHeightCm / 100;
      healthyRangeKg = `${(18.5 * hM * hM).toFixed(1)} - ${(24.9 * hM * hM).toFixed(1)} kg`;
    }

    const prsByExercise = new Map<
      string,
      { maxWeightKg: number; bestEst1RmKg: number; repsAtMax: number }
    >();
    for (const s of setsRows) {
      const est1Rm = Math.round(s.weightKg * (1 + s.reps / 30));
      const existing = prsByExercise.get(s.exerciseName);
      if (!existing || s.weightKg > existing.maxWeightKg || est1Rm > existing.bestEst1RmKg) {
        prsByExercise.set(s.exerciseName, {
          maxWeightKg: Math.max(s.weightKg, existing?.maxWeightKg ?? 0),
          bestEst1RmKg: Math.max(est1Rm, existing?.bestEst1RmKg ?? 0),
          repsAtMax: s.weightKg >= (existing?.maxWeightKg ?? 0) ? s.reps : existing!.repsAtMax,
        });
      }
    }

    const macroTargets = computeMacroTargets({
      bmiWeightKg: latestBmi?.weightKg,
      profileWeightKg: userRow?.weightKg,
      bmi: latestBmi?.bmi,
      goal: userRow?.goal,
      daysPerWeek: userRow?.daysPerWeek,
    });

    return {
      bodyMetrics: {
        currentWeightKg,
        currentWeightLbs: currentWeightKg ? Math.round(currentWeightKg * 2.20462) : null,
        currentHeightCm,
        latestBmi: latestBmi?.bmi ?? null,
        bmiCategory: latestBmi?.category ?? null,
        healthyWeightRangeKg: healthyRangeKg,
        logsCount: bmiHistory.length,
        weightDeltaSinceFirstLogKg: weightDeltaKg,
        bmiTrend: bmiHistory.slice(0, 5).map((b) => ({
          bmi: b.bmi,
          weightKg: b.weightKg,
          date: b.loggedAt.toISOString().slice(0, 10),
        })),
      },
      nutritionTargets: macroTargets,
      activeDietPlan: dietRows[0]
        ? {
            dietType: dietRows[0].dietType,
            calories: dietRows[0].dailyCalories,
            proteinG: dietRows[0].proteinTargetG,
          }
        : null,
      liftingWeightAnalysis: {
        totalCompletedWorkouts: analytics.completedWorkoutsCount,
        totalVolumeKg: analytics.totalVolumeKg,
        thisWeekVolumeKg: analytics.thisWeekVolumeKg,
        currentStreakDays: analytics.currentStreakDays,
        readinessScore: recovery.readinessScore,
        isDeloadNeeded: recovery.isDeloadNeeded,
        recoveryNote: recovery.recommendation,
        topLiftPRs: Array.from(prsByExercise.entries())
          .sort((a, b) => b[1].bestEst1RmKg - a[1].bestEst1RmKg)
          .slice(0, 8)
          .map(([exercise, stats]) => ({
            exercise,
            ...stats,
          })),
      },
    };
  }

  if (toolName === 'get_overload_recommendations') {
    const routineQuery = typeof args.routineQuery === 'string' ? args.routineQuery : undefined;
    const routine = await resolveTargetRoutine(ctx, routineQuery);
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
      ctx.syncFlags.constraintsUpdated = true;
      ctx.actionsTaken.push(`Protected ${jointArea}`);
      return { success: true, protectedJoint: jointArea };
    }

    await db
      .update(constraints)
      .set({ isActive: false, deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(constraints.userId, ctx.userId), eq(constraints.jointArea, jointArea)));

    ctx.syncFlags.constraintsUpdated = true;
    ctx.actionsTaken.push(`Cleared ${jointArea} restriction`);
    return { success: true, clearedJoint: jointArea };
  }

  if (toolName === 'update_diet_plan') {
    const dietType =
      typeof args.dietType === 'string' && VALID_DIET_TYPES.has(args.dietType)
        ? (args.dietType as DietType)
        : undefined;
    const mealsPerDay =
      typeof args.mealsPerDay === 'number'
        ? Math.min(6, Math.max(2, Math.round(args.mealsPerDay)))
        : undefined;
    const allergies = typeof args.allergies === 'string' ? args.allergies.trim() : undefined;
    const forceRegenerate =
      args.forceRegenerate === true || Boolean(dietType || mealsPerDay || allergies !== undefined);

    const plan = await getOrCreateDietPlanForUser(ctx.userId, {
      dietType,
      mealsPerDay,
      allergies,
      forceRegenerate,
    });

    ctx.syncFlags.dietUpdated = true;
    ctx.syncFlags.notificationsUpdated = true;
    ctx.actionsTaken.push(
      `Updated diet (${plan.dietType}, ${plan.calories} kcal, ${plan.proteinG}g protein)`,
    );
    void createAndSendNotification({
      userId: ctx.userId,
      type: 'diet_update',
      title: 'Diet Plan Updated by Bruno AI',
      body: `${plan.dietType.replace('_', '-').toUpperCase()} • ${plan.calories} kcal • ${plan.proteinG}g protein.`,
      data: { screen: 'plan' },
    });

    return {
      success: true,
      dietType: plan.dietType,
      mealsPerDay: plan.mealsPerDay,
      allergies: plan.allergies,
      calories: plan.calories,
      proteinG: plan.proteinG,
      carbsG: plan.carbsG,
      fatsG: plan.fatsG,
      waterLiters: plan.waterLiters,
      meals: plan.meals,
    };
  }

  if (toolName === 'update_user_profile') {
    const updates: Partial<typeof users.$inferInsert> = { updatedAt: new Date() };
    const changes: string[] = [];

    if (typeof args.name === 'string' && args.name.trim()) {
      updates.name = args.name.trim();
      changes.push(`name=${updates.name}`);
    }
    if (args.unit === 'kg' || args.unit === 'lbs') {
      updates.unit = args.unit;
      changes.push(`unit=${args.unit}`);
      ctx.clientActions.push({ type: 'set_unit', unit: args.unit });
    }
    if (typeof args.soundEnabled === 'boolean') {
      updates.soundEnabled = args.soundEnabled;
      changes.push(`sounds=${args.soundEnabled ? 'on' : 'muted'}`);
      ctx.clientActions.push({ type: 'set_sound', enabled: args.soundEnabled });
    }
    if (typeof args.goal === 'string' && VALID_GOALS.has(args.goal)) {
      updates.goal = args.goal as 'strength' | 'muscle' | 'fitness' | 'recomp';
      changes.push(`goal=${args.goal}`);
    }
    if (typeof args.experienceLevel === 'string' && VALID_EXPERIENCE.has(args.experienceLevel)) {
      updates.experienceLevel = args.experienceLevel as 'beginner' | 'intermediate' | 'advanced';
      changes.push(`level=${args.experienceLevel}`);
    }

    if (changes.length === 0) {
      return { error: 'No valid profile fields provided to update.' };
    }

    await db.update(users).set(updates).where(eq(users.id, ctx.userId));
    ctx.syncFlags.profileUpdated = true;
    ctx.actionsTaken.push(`Updated profile (${changes.join(', ')})`);

    return { success: true, changes };
  }

  if (toolName === 'manage_gym_profile') {
    const action = String(args.action || 'list');
    const gyms = await db
      .select()
      .from(gymProfiles)
      .where(and(eq(gymProfiles.userId, ctx.userId), isNull(gymProfiles.deletedAt)))
      .orderBy(desc(gymProfiles.isDefault), desc(gymProfiles.createdAt));

    if (action === 'list') {
      return {
        gyms: gyms.map((g) => ({
          id: g.id,
          name: g.name,
          environmentType: g.environmentType,
          isDefault: g.isDefault,
          maxDumbbellWeightKg: g.maxDumbbellWeightKg,
          hasBarbell: g.hasBarbell,
          hasSquatRack: g.hasSquatRack,
          hasCableStack: g.hasCableStack,
          hasSmithMachine: g.hasSmithMachine,
          hasPullupBar: g.hasPullupBar,
        })),
      };
    }

    const q = String(args.gymQuery || '').toLowerCase().trim();
    const targetGym = q
      ? gyms.find(
          (g) =>
            g.name.toLowerCase().includes(q) || g.environmentType.toLowerCase().includes(q),
        )
      : gyms.find((g) => g.isDefault) || gyms[0];

    if (!targetGym) {
      return {
        error: `No matching gym profile found. Available gyms: ${gyms.map((g) => g.name).join(', ')}`,
      };
    }

    if (action === 'switch') {
      await db
        .update(gymProfiles)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(and(eq(gymProfiles.userId, ctx.userId), isNull(gymProfiles.deletedAt)));

      await db
        .update(gymProfiles)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(eq(gymProfiles.id, targetGym.id));

      ctx.syncFlags.gymUpdated = true;
      ctx.syncFlags.profileUpdated = true;
      ctx.actionsTaken.push(`Switched gym → ${targetGym.name}`);
      return { success: true, activeGym: targetGym.name };
    }

    if (action === 'update_equipment') {
      const equipPatch: Partial<typeof gymProfiles.$inferInsert> = { updatedAt: new Date() };
      if (typeof args.maxDumbbellWeightKg === 'number') {
        equipPatch.maxDumbbellWeightKg = args.maxDumbbellWeightKg;
      }
      if (typeof args.hasBarbell === 'boolean') equipPatch.hasBarbell = args.hasBarbell;
      if (typeof args.hasSquatRack === 'boolean') equipPatch.hasSquatRack = args.hasSquatRack;
      if (typeof args.hasCableStack === 'boolean') equipPatch.hasCableStack = args.hasCableStack;
      if (typeof args.hasSmithMachine === 'boolean') equipPatch.hasSmithMachine = args.hasSmithMachine;
      if (typeof args.hasPullupBar === 'boolean') equipPatch.hasPullupBar = args.hasPullupBar;

      const [updatedGym] = await db
        .update(gymProfiles)
        .set(equipPatch)
        .where(eq(gymProfiles.id, targetGym.id))
        .returning();

      ctx.syncFlags.gymUpdated = true;
      ctx.syncFlags.profileUpdated = true;
      ctx.actionsTaken.push(`Updated equipment for ${targetGym.name}`);
      return { success: true, gym: updatedGym };
    }

    return { error: `Unsupported gym action "${action}".` };
  }

  if (toolName === 'manage_notifications') {
    const action = String(args.action || 'get_settings');

    if (action === 'get_settings') {
      const prefs = await getNotificationPreferences(ctx.userId);
      return { settings: prefs };
    }

    if (action === 'update_settings') {
      const updated = await updateNotificationPreferences(ctx.userId, {
        ...(typeof args.pushEnabled === 'boolean' ? { pushEnabled: args.pushEnabled } : {}),
        ...(typeof args.workoutReminders === 'boolean'
          ? { workoutReminders: args.workoutReminders }
          : {}),
        ...(typeof args.dietReminders === 'boolean' ? { dietReminders: args.dietReminders } : {}),
        ...(typeof args.coachUpdates === 'boolean' ? { coachUpdates: args.coachUpdates } : {}),
        ...(typeof args.reminderHour === 'number'
          ? { reminderHour: Math.max(0, Math.min(23, Math.round(args.reminderHour))) }
          : {}),
        ...(typeof args.reminderMinute === 'number'
          ? { reminderMinute: Math.max(0, Math.min(59, Math.round(args.reminderMinute))) }
          : {}),
        ...(typeof args.timezone === 'string' && args.timezone.trim()
          ? { timezone: args.timezone.trim() }
          : {}),
      });
      ctx.syncFlags.notificationsUpdated = true;
      ctx.actionsTaken.push(
        `Updated notification settings (${String(updated.reminderHour).padStart(2, '0')}:${String(updated.reminderMinute).padStart(2, '0')})`,
      );
      return { success: true, settings: updated };
    }

    if (action === 'send_notification') {
      const title =
        typeof args.title === 'string' && args.title.trim()
          ? args.title.trim()
          : 'Coach Bruno Reminder';
      const body =
        typeof args.body === 'string' && args.body.trim()
          ? args.body.trim()
          : 'Time to lock in your training session and hit your protein target!';
      const created = await createAndSendNotification({
        userId: ctx.userId,
        type: 'coach_tip',
        title,
        body,
        data: { screen: 'ai' },
        bypassCategoryCheck: true,
      });
      ctx.syncFlags.notificationsUpdated = true;
      ctx.actionsTaken.push(`Sent notification: "${title}"`);
      return { success: true, notification: created };
    }

    if (action === 'mark_all_read') {
      await db
        .update(notifications)
        .set({ isRead: true })
        .where(and(eq(notifications.userId, ctx.userId), eq(notifications.isRead, false)));
      ctx.syncFlags.notificationsUpdated = true;
      ctx.actionsTaken.push('Marked notifications as read');
      return { success: true };
    }

    return { error: `Unsupported notification action "${action}".` };
  }

  if (toolName === 'get_program_overview') {
    if (!ctx.activeProgramLoaded) {
      ctx.activeProgram = await getActiveProgramForUser(ctx.userId);
      ctx.activeProgramLoaded = true;
    }
    if (!ctx.activeProgram) {
      return { error: 'No active training program found.' };
    }
    const currentWeekSessions = ctx.activeProgram.sessions.filter(
      (s) => s.weekNumber === ctx.activeProgram!.currentWeek,
    );
    return {
      programName: ctx.activeProgram.name,
      splitType: ctx.activeProgram.splitType,
      goal: ctx.activeProgram.goal,
      currentWeek: ctx.activeProgram.currentWeek,
      totalWeeks: ctx.activeProgram.totalWeeks,
      isDeloadWeek: ctx.activeProgram.isDeloadWeek,
      weeklySchedule: userRow?.weeklySchedule || {},
      currentWeekRoutines: currentWeekSessions.map((s) => ({
        dayNumber: s.dayNumber,
        splitName: s.splitName,
        routineKey: s.routineKey,
        isCompleted: s.isCompleted,
        exercises: s.exercises.map((e) => ({
          name: e.name,
          sets: e.targetSets,
          reps: e.targetReps,
          weightKg: e.targetWeightKg,
          completed: e.isCompleted,
        })),
      })),
    };
  }

  if (toolName === 'complete_workout_session') {
    const routineQuery = typeof args.routineQuery === 'string' ? args.routineQuery : undefined;
    const routine = await resolveTargetRoutine(ctx, routineQuery);
    if (!routine) return { error: 'No active workout routine found to complete.' };

    const rawDate = typeof args.date === 'string' ? args.date.trim().toLowerCase() : 'today';
    const now = new Date();
    const resolveDateIso = (): { dateKey: string; completedAt: Date } => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
        const parsed = new Date(`${rawDate}T12:00:00.000Z`);
        if (!Number.isNaN(parsed.getTime()) && parsed.getTime() <= now.getTime() + 86_400_000) {
          return { dateKey: rawDate, completedAt: parsed };
        }
      }
      if (rawDate === 'yesterday') {
        const d = new Date(now);
        d.setDate(d.getDate() - 1);
        return { dateKey: d.toISOString().slice(0, 10), completedAt: d };
      }
      const mappedIdx = DAY_INDEX_MAP[rawDate];
      if (mappedIdx !== undefined) {
        const currentDow = (now.getDay() + 6) % 7;
        const diff = mappedIdx - currentDow;
        const d = new Date(now);
        d.setDate(d.getDate() + (diff > 0 ? diff - 7 : diff));
        return { dateKey: d.toISOString().slice(0, 10), completedAt: d };
      }
      return { dateKey: now.toISOString().slice(0, 10), completedAt: now };
    };

    const { dateKey, completedAt } = resolveDateIso();
    const rpe =
      typeof args.rpe === 'number' ? Math.max(1, Math.min(10, Number(args.rpe.toFixed(1)))) : 8;
    const validSoreness = new Set(['none', 'mild', 'moderate', 'severe']);
    const jointSoreness =
      typeof args.jointSoreness === 'string' && validSoreness.has(args.jointSoreness)
        ? (args.jointSoreness as 'none' | 'mild' | 'moderate' | 'severe')
        : 'none';
    const triggerCelebration = args.triggerCelebration !== false;

    const todayKey = now.toISOString().slice(0, 10);
    const isBackdated = dateKey < todayKey;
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

    for (const rx of routine.exercises) {
      const reps = rx.actualRepsAchieved ?? parseUpperRepBound(rx.targetReps);
      const weightKg = rx.actualWeightKg ?? rx.targetWeightKg;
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
          exerciseId: rx.exerciseId,
          exerciseName: rx.name,
          primaryMuscleGroup: rx.primaryMuscle,
          setNumber: s,
          reps,
          weightKg,
          rpe,
        });
      }
    }

    if (!isBackdated || !routine.isCompleted) {
      await db
        .update(routines)
        .set({
          isCompleted: true,
          completedAt,
          userRpeRating: rpe,
          jointSoreness,
          updatedAt: now,
        })
        .where(eq(routines.id, routine.id));
    }

    const [createdSession] = await db
      .insert(workoutSessions)
      .values({
        userId: ctx.userId,
        programId: ctx.activeProgram?.id ?? null,
        routineId: routine.id,
        splitName: routine.splitName,
        splitCategory: routine.splitCategory,
        status: 'completed',
        startedAt: completedAt,
        completedAt,
        durationMinutes: routine.estimatedDurationMin,
        totalVolumeKg: Math.round(totalVolumeKg),
        totalReps,
        perceivedRpe: rpe,
        jointSoreness,
      })
      .returning();

    if (setsToInsert.length > 0 && createdSession) {
      await db.insert(sessionSets).values(
        setsToInsert.map((s) => ({
          sessionId: createdSession.id,
          ...s,
          isCompleted: true,
          completedAt,
        })),
      );
    }

    if (jointSoreness === 'severe' && ctx.activeProgram) {
      await db
        .update(programs)
        .set({ isDeloadWeek: true, updatedAt: now })
        .where(eq(programs.id, ctx.activeProgram.id));
    }

    ctx.programMutated = true;
    ctx.activeProgramLoaded = false;
    ctx.syncFlags.programUpdated = true;
    ctx.syncFlags.notificationsUpdated = true;
    ctx.actionsTaken.push(`Completed ${routine.splitName} (${dateKey})`);
    ctx.clientActions.push({
      type: 'complete_workout',
      date: dateKey,
      rpe,
      jointSoreness,
      triggerCelebration,
    });

    return {
      success: true,
      routineName: routine.splitName,
      date: dateKey,
      totalVolumeKg: Math.round(totalVolumeKg),
      totalReps,
      rpe,
      jointSoreness,
    };
  }

  if (toolName === 'control_app_ui') {
    const actionType = String(args.action || '').trim();
    const mode = typeof args.mode === 'string' ? args.mode.trim() : '';

    if (actionType === 'navigate_tab') {
      const validTabs = new Set(['today', 'plan', 'ai', 'stats', 'profile']);
      const tab = validTabs.has(String(args.tab))
        ? (String(args.tab) as 'today' | 'plan' | 'ai' | 'stats' | 'profile')
        : 'today';
      const validSheets = new Set(['account', 'bmi', 'schedule', 'injuries', 'reminders', 'units']);
      const profileSheet = validSheets.has(String(args.profileSheet))
        ? (String(args.profileSheet) as
            | 'account'
            | 'bmi'
            | 'schedule'
            | 'injuries'
            | 'reminders'
            | 'units')
        : null;
      ctx.clientActions.push({ type: 'navigate_tab', tab, profileSheet });
      const label = profileSheet ? `${tab} → ${profileSheet}` : tab;
      ctx.actionsTaken.push(`Opened ${label}`);
      return { success: true, navigatedTo: tab, profileSheet };
    }

    if (actionType === 'set_theme') {
      const themeMode =
        args.themeMode === 'dark' || args.themeMode === 'light' ? args.themeMode : 'toggle';
      ctx.clientActions.push({ type: 'set_theme', mode: themeMode });
      ctx.actionsTaken.push(`Theme: ${themeMode}`);
      return { success: true, themeMode };
    }

    if (actionType === 'set_sound') {
      const enabled = typeof args.enabled === 'boolean' ? args.enabled : true;
      await db
        .update(users)
        .set({ soundEnabled: enabled, updatedAt: new Date() })
        .where(eq(users.id, ctx.userId));
      ctx.syncFlags.profileUpdated = true;
      ctx.clientActions.push({ type: 'set_sound', enabled });
      ctx.actionsTaken.push(`Sound effects ${enabled ? 'enabled' : 'muted'}`);
      return { success: true, soundEnabled: enabled };
    }

    if (actionType === 'set_notif_sound') {
      const enabled = typeof args.enabled === 'boolean' ? args.enabled : true;
      ctx.clientActions.push({ type: 'set_notif_sound', enabled });
      ctx.actionsTaken.push(`Notification sound ${enabled ? 'enabled' : 'muted'}`);
      return { success: true, notificationSoundEnabled: enabled };
    }

    if (actionType === 'set_unit') {
      const unit: 'kg' | 'lbs' = args.unit === 'lbs' ? 'lbs' : 'kg';
      await db
        .update(users)
        .set({ unit, updatedAt: new Date() })
        .where(eq(users.id, ctx.userId));
      ctx.syncFlags.profileUpdated = true;
      ctx.clientActions.push({ type: 'set_unit', unit });
      ctx.actionsTaken.push(`Weight units set to ${unit.toUpperCase()}`);
      return { success: true, unit };
    }

    if (actionType === 'notifications_ui') {
      const notifMode =
        mode === 'close_inbox' || mode === 'test_notification' ? mode : 'open_inbox';
      ctx.clientActions.push({ type: 'notifications_ui', mode: notifMode });
      ctx.actionsTaken.push(`Notifications UI: ${notifMode.replace(/_/g, ' ')}`);
      return { success: true, mode: notifMode };
    }

    if (actionType === 'select_calendar_day') {
      const day = typeof args.day === 'string' ? args.day : undefined;
      const resetWeek = args.resetWeek === true;
      ctx.clientActions.push({ type: 'select_calendar_day', day, resetWeek });
      ctx.actionsTaken.push(resetWeek ? 'Returned calendar to Today' : `Selected calendar day: ${day || 'today'}`);
      return { success: true, day: day || 'today', resetWeek };
    }

    if (actionType === 'workout_ui') {
      const validWorkoutModes = new Set([
        'start_workout',
        'open_exercises_list',
        'open_swap_modal',
        'open_add_exercise_modal',
        'open_split_picker',
      ]);
      const workoutMode = validWorkoutModes.has(mode)
        ? (mode as
            | 'start_workout'
            | 'open_exercises_list'
            | 'open_swap_modal'
            | 'open_add_exercise_modal'
            | 'open_split_picker')
        : 'start_workout';
      const day = typeof args.day === 'string' ? args.day : undefined;
      const exerciseName = typeof args.exerciseName === 'string' ? args.exerciseName : undefined;
      ctx.clientActions.push({ type: 'workout_ui', mode: workoutMode, day, exerciseName });
      ctx.actionsTaken.push(`Workout action: ${workoutMode.replace(/_/g, ' ')}`);
      return { success: true, mode: workoutMode, day, exerciseName };
    }

    if (actionType === 'plan_ui') {
      const validPlanModes = new Set(['share_plan', 'open_day_modal', 'open_exercise_library']);
      const planMode = validPlanModes.has(mode)
        ? (mode as 'share_plan' | 'open_day_modal' | 'open_exercise_library')
        : 'share_plan';
      const day = typeof args.day === 'string' ? args.day : undefined;
      ctx.clientActions.push({ type: 'plan_ui', mode: planMode, day });
      ctx.actionsTaken.push(`Plan action: ${planMode.replace(/_/g, ' ')}`);
      return { success: true, mode: planMode, day };
    }

    if (actionType === 'stats_ui') {
      const split =
        args.split === 'push' || args.split === 'pull' || args.split === 'legs'
          ? args.split
          : undefined;
      const muscle = typeof args.muscle === 'string' ? args.muscle.toLowerCase() : undefined;
      const weekMode =
        args.weekMode === 'this_week' || args.weekMode === 'all_week' ? args.weekMode : undefined;
      const day = typeof args.day === 'string' ? args.day : undefined;
      ctx.clientActions.push({ type: 'stats_ui', split, muscle, weekMode, day });
      ctx.actionsTaken.push('Updated Stats filters');
      return { success: true, split, muscle, weekMode, day };
    }

    if (actionType === 'account_ui') {
      const validAcctModes = new Set([
        'open_login',
        'open_register',
        'upload_photo_gallery',
        'upload_photo_camera',
        'sync_now',
        'logout',
        'open_onboarding',
      ]);
      const acctMode = validAcctModes.has(mode)
        ? (mode as
            | 'open_login'
            | 'open_register'
            | 'upload_photo_gallery'
            | 'upload_photo_camera'
            | 'sync_now'
            | 'logout'
            | 'open_onboarding')
        : 'sync_now';
      ctx.clientActions.push({ type: 'account_ui', mode: acctMode });
      ctx.actionsTaken.push(`Account action: ${acctMode.replace(/_/g, ' ')}`);
      return { success: true, mode: acctMode };
    }

    if (actionType === 'coach_ui') {
      const validCoachModes = new Set([
        'new_chat',
        'open_history',
        'clear_history',
        'open_camera',
        'open_photos',
        'open_files',
        'start_voice_note',
      ]);
      const coachMode = validCoachModes.has(mode)
        ? (mode as
            | 'new_chat'
            | 'open_history'
            | 'clear_history'
            | 'open_camera'
            | 'open_photos'
            | 'open_files'
            | 'start_voice_note')
        : 'open_history';
      ctx.clientActions.push({ type: 'coach_ui', mode: coachMode });
      ctx.actionsTaken.push(`Coach action: ${coachMode.replace(/_/g, ' ')}`);
      return { success: true, mode: coachMode };
    }

    return { error: `Unsupported UI action "${actionType}".` };
  }

  return { error: `Unknown tool "${toolName}".` };
}
