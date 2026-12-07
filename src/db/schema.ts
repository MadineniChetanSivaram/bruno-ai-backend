import { sql } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const DEFAULT_WEEKLY_SCHEDULE: Record<number, string> = {
  0: 'push',
  1: 'rest',
  2: 'pull',
  3: 'rest',
  4: 'legs',
  5: 'rest',
  6: 'rest',
};

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    name: text('name'),
    role: text('role', { enum: ['user', 'admin'] }).notNull().default('user'),
    goal: text('goal', { enum: ['strength', 'muscle', 'fitness', 'recomp'] })
      .notNull()
      .default('strength'),
    experienceLevel: text('experience_level', {
      enum: ['beginner', 'intermediate', 'advanced'],
    })
      .notNull()
      .default('intermediate'),
    unit: text('unit', { enum: ['kg', 'lbs'] }).notNull().default('kg'),
    daysPerWeek: integer('days_per_week').notNull().default(4),
    sessionDurationMinutes: integer('session_duration_minutes').notNull().default(45),
    onboardingCompleted: boolean('onboarding_completed').notNull().default(false),
    heightCm: doublePrecision('height_cm'),
    weightKg: doublePrecision('weight_kg'),
    weeklySchedule: jsonb('weekly_schedule')
      .$type<Record<number, string>>()
      .notNull()
      .default(DEFAULT_WEEKLY_SCHEDULE),
    soundEnabled: boolean('sound_enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('users_email_active_unique')
      .on(table.email)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

export const userSessions = pgTable(
  'user_sessions',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    jtiHash: text('jti_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    index('user_sessions_user_id_idx').on(table.userId),
    uniqueIndex('user_sessions_jti_hash_unique').on(table.jtiHash),
  ],
);

export const gymProfiles = pgTable(
  'gym_profiles',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    environmentType: text('environment_type', {
      enum: ['commercial', 'apartment', 'home'],
    })
      .notNull()
      .default('commercial'),
    maxDumbbellWeightKg: doublePrecision('max_dumbbell_weight_kg').default(50),
    hasBarbell: boolean('has_barbell').notNull().default(true),
    hasSquatRack: boolean('has_squat_rack').notNull().default(true),
    hasBench: boolean('has_bench').notNull().default(true),
    hasCableStack: boolean('has_cable_stack').notNull().default(true),
    hasSmithMachine: boolean('has_smith_machine').notNull().default(true),
    hasPullupBar: boolean('has_pullup_bar').notNull().default(true),
    hasAdjustableBench: boolean('has_adjustable_bench').notNull().default(true),
    hasDumbbells: boolean('has_dumbbells').notNull().default(true),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [index('gym_profiles_user_id_idx').on(table.userId)],
);

export const constraints = pgTable(
  'constraints',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    jointArea: text('joint_area').notNull(),
    restrictionType: text('restriction_type').notNull().default('pain'),
    notes: text('notes'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [index('constraints_user_id_idx').on(table.userId)],
);

export const exercises = pgTable(
  'exercises',
  {
    id: text('id').primaryKey(),
    datasetId: text('dataset_id'),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    primaryMuscleGroup: text('primary_muscle_group').notNull(),
    secondaryMuscleGroups: jsonb('secondary_muscle_groups')
      .$type<string[]>()
      .notNull()
      .default([]),
    movementPattern: text('movement_pattern').notNull(),
    requiredEquipment: text('required_equipment').notNull(),
    contraindicatedInjuries: jsonb('contraindicated_injuries')
      .$type<string[]>()
      .notNull()
      .default([]),
    defaultRepsMin: integer('default_reps_min').notNull().default(8),
    defaultRepsMax: integer('default_reps_max').notNull().default(12),
    defaultSets: integer('default_sets').notNull().default(3),
    defaultRpe: doublePrecision('default_rpe').notNull().default(8),
    isCompound: boolean('is_compound').notNull().default(true),
    cueNote: text('cue_note').notNull().default('Controlled tempo, full range of motion.'),
    instructionSteps: jsonb('instruction_steps').$type<string[]>().notNull().default([]),
    image: text('image'),
    gifUrl: text('gif_url'),
    cdnImageUrl: text('cdn_image_url'),
    cdnGifUrl: text('cdn_gif_url'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    index('exercises_muscle_idx').on(table.primaryMuscleGroup),
    index('exercises_pattern_idx').on(table.movementPattern),
    index('exercises_equipment_idx').on(table.requiredEquipment),
  ],
);

export const programs = pgTable(
  'programs',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    gymProfileId: uuid('gym_profile_id').references(() => gymProfiles.id, {
      onDelete: 'set null',
    }),
    name: text('name').notNull(),
    splitType: text('split_type', {
      enum: ['Push/Pull/Legs', 'Upper/Lower', 'Full Body'],
    })
      .notNull()
      .default('Upper/Lower'),
    goal: text('goal', { enum: ['strength', 'muscle', 'fitness', 'recomp'] })
      .notNull()
      .default('strength'),
    totalWeeks: integer('total_weeks').notNull().default(6),
    currentWeek: integer('current_week').notNull().default(1),
    daysPerWeek: integer('days_per_week').notNull().default(4),
    sessionDurationMinutes: integer('session_duration_minutes').notNull().default(45),
    isDeloadWeek: boolean('is_deload_week').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [index('programs_user_id_idx').on(table.userId)],
);

export const routines = pgTable(
  'routines',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    programId: uuid('program_id')
      .notNull()
      .references(() => programs.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    weekNumber: integer('week_number').notNull().default(1),
    dayNumber: integer('day_number').notNull().default(1),
    routineKey: text('routine_key').notNull().default('push'),
    splitName: text('split_name').notNull(),
    splitCategory: text('split_category').notNull().default('Push'),
    estimatedDurationMin: integer('estimated_duration_min').notNull().default(45),
    isCompleted: boolean('is_completed').notNull().default(false),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    userRpeRating: doublePrecision('user_rpe_rating'),
    jointSoreness: text('joint_soreness'),
    sessionNotes: text('session_notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    index('routines_program_id_idx').on(table.programId),
    index('routines_user_id_idx').on(table.userId),
  ],
);

export const routineExercises = pgTable(
  'routine_exercises',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    routineId: uuid('routine_id')
      .notNull()
      .references(() => routines.id, { onDelete: 'cascade' }),
    exerciseId: text('exercise_id')
      .notNull()
      .references(() => exercises.id, { onDelete: 'restrict' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sortOrder: integer('sort_order').notNull().default(0),
    targetSets: integer('target_sets').notNull().default(3),
    targetReps: text('target_reps').notNull().default('8 - 10'),
    targetWeightKg: doublePrecision('target_weight_kg').notNull().default(20),
    targetRpe: doublePrecision('target_rpe').notNull().default(8),
    cueNote: text('cue_note').notNull().default('Controlled eccentric, clean reps.'),
    isCompleted: boolean('is_completed').notNull().default(false),
    actualWeightKg: doublePrecision('actual_weight_kg'),
    actualRepsAchieved: integer('actual_reps_achieved'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    index('routine_exercises_routine_id_idx').on(table.routineId),
    index('routine_exercises_user_id_idx').on(table.userId),
  ],
);

export const workoutSessions = pgTable(
  'workout_sessions',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    programId: uuid('program_id').references(() => programs.id, { onDelete: 'set null' }),
    routineId: uuid('routine_id').references(() => routines.id, { onDelete: 'set null' }),
    gymProfileId: uuid('gym_profile_id').references(() => gymProfiles.id, {
      onDelete: 'set null',
    }),
    splitName: text('split_name').notNull().default('Freestyle Session'),
    splitCategory: text('split_category').notNull().default('Full Body'),
    status: text('status', { enum: ['in_progress', 'completed', 'cancelled'] })
      .notNull()
      .default('in_progress'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().default(sql`now()`),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    durationMinutes: integer('duration_minutes').notNull().default(0),
    totalVolumeKg: doublePrecision('total_volume_kg').notNull().default(0),
    totalReps: integer('total_reps').notNull().default(0),
    perceivedRpe: doublePrecision('perceived_rpe'),
    jointSoreness: text('joint_soreness'),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    index('workout_sessions_user_id_idx').on(table.userId),
    index('workout_sessions_completed_at_idx').on(table.completedAt),
  ],
);

export const sessionSets = pgTable(
  'session_sets',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => workoutSessions.id, { onDelete: 'cascade' }),
    routineExerciseId: uuid('routine_exercise_id').references(() => routineExercises.id, {
      onDelete: 'set null',
    }),
    exerciseId: text('exercise_id')
      .notNull()
      .references(() => exercises.id, { onDelete: 'restrict' }),
    exerciseName: text('exercise_name').notNull(),
    primaryMuscleGroup: text('primary_muscle_group').notNull().default('chest'),
    setNumber: integer('set_number').notNull().default(1),
    reps: integer('reps').notNull().default(8),
    weightKg: doublePrecision('weight_kg').notNull().default(20),
    rpe: doublePrecision('rpe').default(8),
    isCompleted: boolean('is_completed').notNull().default(true),
    completedAt: timestamp('completed_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [index('session_sets_session_id_idx').on(table.sessionId)],
);

export const bmiLogs = pgTable(
  'bmi_logs',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    weightKg: doublePrecision('weight_kg').notNull(),
    heightCm: doublePrecision('height_cm').notNull(),
    bmi: doublePrecision('bmi').notNull(),
    category: text('category').notNull(),
    unit: text('unit', { enum: ['kg', 'lbs'] }).notNull().default('kg'),
    loggedAt: timestamp('logged_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [index('bmi_logs_user_id_idx').on(table.userId)],
);

export interface DietMealItem {
  slot: string;
  title: string;
  timing: string;
  foods: string[];
  calories: number;
  proteinG: number;
  carbsG: number;
  fatsG: number;
}

export const dietPlans = pgTable(
  'diet_plans',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    dietType: text('diet_type', { enum: ['non_veg', 'eggetarian', 'veg', 'vegan'] })
      .notNull()
      .default('non_veg'),
    mealsPerDay: integer('meals_per_day').notNull().default(4),
    allergies: text('allergies').notNull().default(''),
    dailyCalories: integer('daily_calories').notNull(),
    proteinTargetG: integer('protein_target_g').notNull(),
    carbsTargetG: integer('carbs_target_g').notNull(),
    fatsTargetG: integer('fats_target_g').notNull(),
    waterLiters: doublePrecision('water_liters').notNull().default(3.0),
    mealsJson: jsonb('meals_json').$type<DietMealItem[]>().notNull(),
    coachingTip: text('coaching_tip').notNull().default(''),
    aiPowered: boolean('ai_powered').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [uniqueIndex('diet_plans_user_id_unique').on(table.userId)],
);

export const coachMessages = pgTable(
  'coach_messages',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionId: text('session_id'),
    sender: text('sender', { enum: ['user', 'bruno'] }).notNull(),
    message: text('message').notNull(),
    category: text('category').notNull().default('general'),
    interactionId: text('interaction_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    index('coach_messages_user_id_idx').on(table.userId),
    index('coach_messages_session_id_idx').on(table.userId, table.sessionId),
  ],
);

export type NotificationType =
  | 'workout_reminder'
  | 'diet_update'
  | 'overload_pr'
  | 'coach_tip'
  | 'streak'
  | 'system';

export interface ExpoPushTokenEntry {
  token: string;
  platform: string;
  updatedAt: string;
}

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type', {
      enum: ['workout_reminder', 'diet_update', 'overload_pr', 'coach_tip', 'streak', 'system'],
    })
      .notNull()
      .default('system'),
    title: text('title').notNull(),
    body: text('body').notNull(),
    dataJson: jsonb('data_json').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    isRead: boolean('is_read').notNull().default(false),
    pushedAt: timestamp('pushed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    index('notifications_user_id_idx').on(table.userId),
    index('notifications_user_read_idx').on(table.userId, table.isRead),
  ],
);

export const notificationSettings = pgTable(
  'notification_settings',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    pushEnabled: boolean('push_enabled').notNull().default(true),
    workoutReminders: boolean('workout_reminders').notNull().default(true),
    dietReminders: boolean('diet_reminders').notNull().default(true),
    coachUpdates: boolean('coach_updates').notNull().default(true),
    reminderHour: integer('reminder_hour').notNull().default(8),
    reminderMinute: integer('reminder_minute').notNull().default(0),
    timezone: text('timezone').notNull().default('UTC'),
    expoPushTokensJson: jsonb('expo_push_tokens_json')
      .$type<ExpoPushTokenEntry[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [uniqueIndex('notification_settings_user_id_unique').on(table.userId)],
);

export const passwordResetOtps = pgTable(
  'password_reset_otps',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    otpHash: text('otp_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    index('password_reset_otps_user_id_idx').on(table.userId),
    index('password_reset_otps_email_created_idx').on(table.email, table.createdAt),
  ],
);
