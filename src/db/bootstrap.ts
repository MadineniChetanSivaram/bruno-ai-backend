import { pool } from './connection.js';

/**
 * Ensures all PostgreSQL tables and indexes exist idempotently.
 * Allows seamless zero-config deployments on Render + Neon PostgreSQL.
 */
export async function ensureSchemaReady(): Promise<void> {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;

    CREATE TABLE IF NOT EXISTS users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text NOT NULL,
      password_hash text NOT NULL,
      name text,
      role text NOT NULL DEFAULT 'user',
      goal text NOT NULL DEFAULT 'strength',
      experience_level text NOT NULL DEFAULT 'intermediate',
      unit text NOT NULL DEFAULT 'kg',
      days_per_week integer NOT NULL DEFAULT 4,
      session_duration_minutes integer NOT NULL DEFAULT 45,
      onboarding_completed boolean NOT NULL DEFAULT false,
      height_cm double precision,
      weight_kg double precision,
      weekly_schedule jsonb NOT NULL DEFAULT '{"0":"push","1":"rest","2":"pull","3":"rest","4":"legs","5":"rest","6":"rest"}'::jsonb,
      sound_enabled boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz
    );

    CREATE UNIQUE INDEX IF NOT EXISTS users_email_active_unique
      ON users (email) WHERE deleted_at IS NULL;

    CREATE TABLE IF NOT EXISTS user_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      jti_hash text NOT NULL,
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions(user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS user_sessions_jti_hash_unique ON user_sessions(jti_hash);

    CREATE TABLE IF NOT EXISTS gym_profiles (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name text NOT NULL,
      environment_type text NOT NULL DEFAULT 'commercial',
      max_dumbbell_weight_kg double precision DEFAULT 50,
      has_barbell boolean NOT NULL DEFAULT true,
      has_squat_rack boolean NOT NULL DEFAULT true,
      has_bench boolean NOT NULL DEFAULT true,
      has_cable_stack boolean NOT NULL DEFAULT true,
      has_smith_machine boolean NOT NULL DEFAULT true,
      has_pullup_bar boolean NOT NULL DEFAULT true,
      has_adjustable_bench boolean NOT NULL DEFAULT true,
      has_dumbbells boolean NOT NULL DEFAULT true,
      is_default boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz
    );

    CREATE INDEX IF NOT EXISTS gym_profiles_user_id_idx ON gym_profiles(user_id);

    CREATE TABLE IF NOT EXISTS constraints (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      joint_area text NOT NULL,
      restriction_type text NOT NULL DEFAULT 'pain',
      notes text,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz
    );

    CREATE INDEX IF NOT EXISTS constraints_user_id_idx ON constraints(user_id);

    CREATE TABLE IF NOT EXISTS exercises (
      id text PRIMARY KEY,
      dataset_id text,
      user_id uuid REFERENCES users(id) ON DELETE CASCADE,
      name text NOT NULL,
      primary_muscle_group text NOT NULL,
      secondary_muscle_groups jsonb NOT NULL DEFAULT '[]'::jsonb,
      movement_pattern text NOT NULL,
      required_equipment text NOT NULL,
      contraindicated_injuries jsonb NOT NULL DEFAULT '[]'::jsonb,
      default_reps_min integer NOT NULL DEFAULT 8,
      default_reps_max integer NOT NULL DEFAULT 12,
      default_sets integer NOT NULL DEFAULT 3,
      default_rpe double precision NOT NULL DEFAULT 8,
      is_compound boolean NOT NULL DEFAULT true,
      cue_note text NOT NULL DEFAULT 'Controlled tempo, full range of motion.',
      instruction_steps jsonb NOT NULL DEFAULT '[]'::jsonb,
      image text,
      gif_url text,
      cdn_image_url text,
      cdn_gif_url text,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS exercises_muscle_idx ON exercises(primary_muscle_group);
    CREATE INDEX IF NOT EXISTS exercises_pattern_idx ON exercises(movement_pattern);
    CREATE INDEX IF NOT EXISTS exercises_equipment_idx ON exercises(required_equipment);

    CREATE TABLE IF NOT EXISTS programs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      gym_profile_id uuid REFERENCES gym_profiles(id) ON DELETE SET NULL,
      name text NOT NULL,
      split_type text NOT NULL DEFAULT 'Upper/Lower',
      goal text NOT NULL DEFAULT 'strength',
      total_weeks integer NOT NULL DEFAULT 6,
      current_week integer NOT NULL DEFAULT 1,
      days_per_week integer NOT NULL DEFAULT 4,
      session_duration_minutes integer NOT NULL DEFAULT 45,
      is_deload_week boolean NOT NULL DEFAULT false,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz
    );

    CREATE INDEX IF NOT EXISTS programs_user_id_idx ON programs(user_id);

    CREATE TABLE IF NOT EXISTS routines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      program_id uuid NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      week_number integer NOT NULL DEFAULT 1,
      day_number integer NOT NULL DEFAULT 1,
      routine_key text NOT NULL DEFAULT 'push',
      split_name text NOT NULL,
      split_category text NOT NULL DEFAULT 'Push',
      estimated_duration_min integer NOT NULL DEFAULT 45,
      is_completed boolean NOT NULL DEFAULT false,
      completed_at timestamptz,
      user_rpe_rating double precision,
      joint_soreness text,
      session_notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS routines_program_id_idx ON routines(program_id);
    CREATE INDEX IF NOT EXISTS routines_user_id_idx ON routines(user_id);

    CREATE TABLE IF NOT EXISTS routine_exercises (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      routine_id uuid NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
      exercise_id text NOT NULL REFERENCES exercises(id) ON DELETE RESTRICT,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sort_order integer NOT NULL DEFAULT 0,
      target_sets integer NOT NULL DEFAULT 3,
      target_reps text NOT NULL DEFAULT '8 - 10',
      target_weight_kg double precision NOT NULL DEFAULT 20,
      target_rpe double precision NOT NULL DEFAULT 8,
      cue_note text NOT NULL DEFAULT 'Controlled eccentric, clean reps.',
      is_completed boolean NOT NULL DEFAULT false,
      actual_weight_kg double precision,
      actual_reps_achieved integer,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS routine_exercises_routine_id_idx ON routine_exercises(routine_id);
    CREATE INDEX IF NOT EXISTS routine_exercises_user_id_idx ON routine_exercises(user_id);

    CREATE TABLE IF NOT EXISTS workout_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      program_id uuid REFERENCES programs(id) ON DELETE SET NULL,
      routine_id uuid REFERENCES routines(id) ON DELETE SET NULL,
      gym_profile_id uuid REFERENCES gym_profiles(id) ON DELETE SET NULL,
      split_name text NOT NULL DEFAULT 'Freestyle Session',
      split_category text NOT NULL DEFAULT 'Full Body',
      status text NOT NULL DEFAULT 'in_progress',
      started_at timestamptz NOT NULL DEFAULT now(),
      completed_at timestamptz,
      duration_minutes integer NOT NULL DEFAULT 0,
      total_volume_kg double precision NOT NULL DEFAULT 0,
      total_reps integer NOT NULL DEFAULT 0,
      perceived_rpe double precision,
      joint_soreness text,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS workout_sessions_user_id_idx ON workout_sessions(user_id);
    CREATE INDEX IF NOT EXISTS workout_sessions_completed_at_idx ON workout_sessions(completed_at);

    CREATE TABLE IF NOT EXISTS session_sets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      session_id uuid NOT NULL REFERENCES workout_sessions(id) ON DELETE CASCADE,
      routine_exercise_id uuid REFERENCES routine_exercises(id) ON DELETE SET NULL,
      exercise_id text NOT NULL REFERENCES exercises(id) ON DELETE RESTRICT,
      exercise_name text NOT NULL,
      primary_muscle_group text NOT NULL DEFAULT 'chest',
      set_number integer NOT NULL DEFAULT 1,
      reps integer NOT NULL DEFAULT 8,
      weight_kg double precision NOT NULL DEFAULT 20,
      rpe double precision DEFAULT 8,
      is_completed boolean NOT NULL DEFAULT true,
      completed_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS session_sets_session_id_idx ON session_sets(session_id);

    CREATE TABLE IF NOT EXISTS bmi_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      weight_kg double precision NOT NULL,
      height_cm double precision NOT NULL,
      bmi double precision NOT NULL,
      category text NOT NULL,
      unit text NOT NULL DEFAULT 'kg',
      logged_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS bmi_logs_user_id_idx ON bmi_logs(user_id);

    CREATE TABLE IF NOT EXISTS coach_messages (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id text,
      sender text NOT NULL,
      message text NOT NULL,
      category text NOT NULL DEFAULT 'general',
      interaction_id text,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    ALTER TABLE coach_messages ADD COLUMN IF NOT EXISTS interaction_id text;
    ALTER TABLE coach_messages ADD COLUMN IF NOT EXISTS session_id text;

    CREATE INDEX IF NOT EXISTS coach_messages_user_id_idx ON coach_messages(user_id);
    CREATE INDEX IF NOT EXISTS coach_messages_session_id_idx ON coach_messages(user_id, session_id);

    CREATE TABLE IF NOT EXISTS diet_plans (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      diet_type text NOT NULL DEFAULT 'non_veg',
      meals_per_day integer NOT NULL DEFAULT 4,
      allergies text NOT NULL DEFAULT '',
      daily_calories integer NOT NULL,
      protein_target_g integer NOT NULL,
      carbs_target_g integer NOT NULL,
      fats_target_g integer NOT NULL,
      water_liters double precision NOT NULL DEFAULT 3.0,
      meals_json jsonb NOT NULL DEFAULT '[]'::jsonb,
      coaching_tip text NOT NULL DEFAULT '',
      ai_powered boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS diet_plans_user_id_unique ON diet_plans(user_id);

    CREATE TABLE IF NOT EXISTS notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type text NOT NULL DEFAULT 'system',
      title text NOT NULL,
      body text NOT NULL,
      data_json jsonb NOT NULL DEFAULT '{}'::jsonb,
      is_read boolean NOT NULL DEFAULT false,
      pushed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS notifications_user_id_idx ON notifications(user_id);
    CREATE INDEX IF NOT EXISTS notifications_user_read_idx ON notifications(user_id, is_read);

    CREATE TABLE IF NOT EXISTS notification_settings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      push_enabled boolean NOT NULL DEFAULT true,
      workout_reminders boolean NOT NULL DEFAULT true,
      diet_reminders boolean NOT NULL DEFAULT true,
      coach_updates boolean NOT NULL DEFAULT true,
      reminder_hour integer NOT NULL DEFAULT 8,
      reminder_minute integer NOT NULL DEFAULT 0,
      timezone text NOT NULL DEFAULT 'UTC',
      expo_push_tokens_json jsonb NOT NULL DEFAULT '[]'::jsonb,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS notification_settings_user_id_unique ON notification_settings(user_id);

    CREATE TABLE IF NOT EXISTS password_reset_otps (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email text NOT NULL,
      otp_hash text NOT NULL,
      expires_at timestamptz NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      verified_at timestamptz,
      used_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS password_reset_otps_user_id_idx ON password_reset_otps(user_id);
    CREATE INDEX IF NOT EXISTS password_reset_otps_email_created_idx ON password_reset_otps(email, created_at);
  `);
}
