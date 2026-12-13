import 'dotenv/config';
import { z } from 'zod';

const booleanPreprocess = (val: unknown) => {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (['false', '0', 'off', 'no'].includes(lower)) return false;
    if (['true', '1', 'on', 'yes'].includes(lower)) return true;
  }
  return val;
};

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_SECRET: z.string().min(1, 'JWT_SECRET is required'),
  GEMINI_API_KEY: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  BREVO_API_KEY: z.string().optional(),
  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  SMTP_SECURE: z.preprocess(booleanPreprocess, z.boolean()).default(true),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().optional(),
  MAIL_WEBHOOK_URL: z.string().optional(),
  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  BROADCAST_SECRET: z.string().optional(),
  EMAIL_FROM: z.string().default('Bruno AI <onboarding@resend.dev>'),
  OTP_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(60).default(10),
  AUTO_MIGRATE: z.preprocess(booleanPreprocess, z.boolean()).default(true),
  AUTO_SEED: z.preprocess(booleanPreprocess, z.boolean()).default(true),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(200),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  CORS_ENABLED: z.preprocess(booleanPreprocess, z.boolean()).default(true),
  CORS_ORIGIN: z.string().default('*'),
  CORS_CREDENTIALS: z.preprocess(booleanPreprocess, z.boolean()).default(true),
});

export type Env = z.infer<typeof envSchema>;

export function validateEnv(input: Record<string, unknown> = process.env): Env {
  const result = envSchema.safeParse(input);

  if (!result.success) {
    const errorDetails = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join(', ');
    throw new Error(`Invalid environment configuration: ${errorDetails}`);
  }

  return result.data;
}

export const env = validateEnv();
