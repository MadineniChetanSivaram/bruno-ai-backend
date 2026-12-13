import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { signAccessToken } from '../auth/jwt.js';
import {
  normalizeEmail,
  requestPasswordResetOtp,
  resetPasswordWithOtp,
  verifyPasswordResetOtp,
} from '../auth/otpService.js';
import { hashPassword, verifyPassword } from '../auth/password.js';
import {
  createSession,
  revokeSession,
  rotateSession,
} from '../auth/sessionService.js';
import { db } from '../db/connection.js';
import { users } from '../db/schema.js';
import { fail, ok } from '../utils/response.js';
import { toUserResponse } from '../utils/userSerializer.js';

const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please provide a valid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters long'),
  name: z.string().trim().min(1).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().min(1, 'Email is required'),
  password: z.string().min(1, 'Password is required'),
});

const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please provide a valid email address'),
});

const verifyOtpSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please provide a valid email address'),
  otp: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Verification code must be 6 digits'),
});

const resetPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please provide a valid email address'),
  otp: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Verification code must be 6 digits'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters long'),
});

const userSelectFields = {
  id: users.id,
  email: users.email,
  name: users.name,
  role: users.role,
  goal: users.goal,
  experienceLevel: users.experienceLevel,
  unit: users.unit,
  daysPerWeek: users.daysPerWeek,
  sessionDurationMinutes: users.sessionDurationMinutes,
  onboardingCompleted: users.onboardingCompleted,
  heightCm: users.heightCm,
  weightKg: users.weightKg,
  weeklySchedule: users.weeklySchedule,
  soundEnabled: users.soundEnabled,
  createdAt: users.createdAt,
};

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/register',
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: 60000,
        },
      },
      schema: {
        tags: ['Auth'],
        summary: 'Register a new user',
        description: 'Creates a new user account with hashed password and returns access/refresh tokens.',
      },
    },
    async (request, reply) => {
      const parsed = registerSchema.safeParse(request.body);

      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid request body', parsed.error.issues));
      }

      const email = normalizeEmail(parsed.data.email);
      const { password, name } = parsed.data;

      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(and(sql`lower(${users.email}) = ${email}`, isNull(users.deletedAt)))
        .limit(1);

      if (existing.length > 0) {
        return reply
          .status(409)
          .send(fail('CONFLICT', 'Email already registered', []));
      }

      const passwordHash = await hashPassword(password);

      const [user] = await db
        .insert(users)
        .values({ email, passwordHash, name: name ?? null, role: 'user' })
        .returning(userSelectFields);

      const token = signAccessToken(user.id);
      const { refreshToken } = await createSession(user.id);

      return reply.status(201).send(
        ok({
          user: toUserResponse(user),
          token,
          refreshToken,
        }),
      );
    },
  );

  app.post(
    '/login',
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: 60000,
        },
      },
      schema: {
        tags: ['Auth'],
        summary: 'User login',
        description: 'Authenticates email/password credentials and issues a fresh token pair.',
      },
    },
    async (request, reply) => {
      const parsed = loginSchema.safeParse(request.body);

      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid request body', parsed.error.issues));
      }

      const email = normalizeEmail(parsed.data.email);
      const { password } = parsed.data;

      const [user] = await db
        .select({
          ...userSelectFields,
          passwordHash: users.passwordHash,
        })
        .from(users)
        .where(and(sql`lower(${users.email}) = ${email}`, isNull(users.deletedAt)))
        .limit(1);

      if (!user) {
        return reply
          .status(401)
          .send(fail('UNAUTHORIZED', 'Invalid email or password', []));
      }

      const isValid = await verifyPassword(user.passwordHash, password);

      if (!isValid) {
        return reply
          .status(401)
          .send(fail('UNAUTHORIZED', 'Invalid email or password', []));
      }

      const token = signAccessToken(user.id);
      const { refreshToken } = await createSession(user.id);

      return reply.status(200).send(
        ok({
          user: toUserResponse(user),
          token,
          refreshToken,
        }),
      );
    },
  );

  app.post(
    '/refresh',
    {
      config: {
        rateLimit: {
          max: 30,
          timeWindow: 60000,
        },
      },
      schema: {
        tags: ['Auth'],
        summary: 'Refresh token rotation',
        description: 'Rotates an active refresh token with single-use replay protection.',
      },
    },
    async (request, reply) => {
      const parsed = refreshTokenSchema.safeParse(request.body);

      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid request body', parsed.error.issues));
      }

      const result = await rotateSession(parsed.data.refreshToken);

      return reply.status(200).send(
        ok({
          token: result.accessToken,
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
        }),
      );
    },
  );

  app.post(
    '/logout',
    {
      schema: {
        tags: ['Auth'],
        summary: 'User logout',
        description: 'Revokes the active refresh token session in the database.',
      },
    },
    async (request, reply) => {
      const parsed = refreshTokenSchema.safeParse(request.body);

      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid request body', parsed.error.issues));
      }

      await revokeSession(parsed.data.refreshToken);

      return reply.status(200).send(ok({ success: true }));
    },
  );

  for (const path of ['/forgot-password', '/auth/forgot-password'] as const) {
    app.post(
      path,
      {
        config: {
          rateLimit: {
            max: 5,
            timeWindow: 60000,
          },
        },
        schema: {
          tags: ['Auth'],
          summary: 'Request password reset 6-digit OTP',
          description:
            'Generates a time-limited 6-digit OTP for password recovery and dispatches it via configured delivery channels.',
        },
      },
      async (request, reply) => {
        const parsed = forgotPasswordSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid request body', parsed.error.issues));
        }

        const result = await requestPasswordResetOtp(parsed.data.email);
        return reply.status(200).send(
          ok({
            sent: true,
            expiresInMinutes: result.expiresInMinutes,
            emailSent: result.emailSent,
            pushSent: result.pushSent,
            emailDeliveryConfigured: result.emailDeliveryConfigured,
            ...(result.emailFailureCode ? { emailFailureCode: result.emailFailureCode } : {}),
            message:
              'If an account exists for that email, a 6-digit verification code has been sent.',
            ...(result.devOtp ? { devOtp: result.devOtp } : {}),
          }),
        );
      },
    );
  }

  for (const path of ['/verify-otp', '/auth/verify-otp'] as const) {
    app.post(
      path,
      {
        config: {
          rateLimit: {
            max: 15,
            timeWindow: 60000,
          },
        },
        schema: {
          tags: ['Auth'],
          summary: 'Verify password reset 6-digit OTP',
          description: 'Validates a 6-digit password reset OTP before changing the password.',
        },
      },
      async (request, reply) => {
        const parsed = verifyOtpSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid request body', parsed.error.issues));
        }

        const result = await verifyPasswordResetOtp(parsed.data.email, parsed.data.otp);
        if (!result.valid) {
          return reply
            .status(400)
            .send(fail('INVALID_OTP', result.reason || 'Invalid or expired verification code', []));
        }

        return reply.status(200).send(ok({ verified: true }));
      },
    );
  }

  for (const path of ['/reset-password', '/auth/reset-password'] as const) {
    app.post(
      path,
      {
        config: {
          rateLimit: {
            max: 10,
            timeWindow: 60000,
          },
        },
        schema: {
          tags: ['Auth'],
          summary: 'Reset password using verified 6-digit OTP',
          description:
            'Resets the user password after verifying the 6-digit OTP and revokes all active sessions.',
        },
      },
      async (request, reply) => {
        const parsed = resetPasswordSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid request body', parsed.error.issues));
        }

        const result = await resetPasswordWithOtp(
          parsed.data.email,
          parsed.data.otp,
          parsed.data.newPassword,
        );
        if (!result.success) {
          return reply
            .status(400)
            .send(fail('INVALID_OTP', result.reason || 'Invalid or expired verification code', []));
        }

        return reply.status(200).send(
          ok({
            reset: true,
            message: 'Password updated successfully. You can now log in with your new password.',
          }),
        );
      },
    );
  }
}
