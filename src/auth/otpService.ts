import crypto from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { db } from '../db/connection.js';
import { notificationSettings, passwordResetOtps, users } from '../db/schema.js';
import { sha256Hex } from './jwt.js';
import { hashPassword } from './password.js';
import { revokeAllSessionsForUser } from './sessionService.js';
import { isExpoPushToken, sendFcmMulticast } from '../modules/notifications/fcm.js';

const MAX_OTP_ATTEMPTS = 5;
const RESEND_URL = 'https://api.resend.com/emails';
const BREVO_URL = 'https://api.brevo.com/v3/smtp/email';
const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

export function isEmailDeliveryConfigured(cfg: {
  RESEND_API_KEY?: string;
  BREVO_API_KEY?: string;
  MAIL_WEBHOOK_URL?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
} = env): boolean {
  return Boolean(
    cfg.RESEND_API_KEY?.trim() ||
      cfg.BREVO_API_KEY?.trim() ||
      cfg.MAIL_WEBHOOK_URL?.trim() ||
      (cfg.SMTP_USER?.trim() && cfg.SMTP_PASS?.trim()),
  );
}

function classifyEmailError(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err)).toUpperCase();
  if (msg.includes('ETIMEDOUT') || msg.includes('TIMEOUT')) return 'SMTP_TIMEOUT';
  if (msg.includes('ECONNREFUSED') || msg.includes('ENETUNREACH') || msg.includes('EHOSTUNREACH')) {
    return 'SMTP_PORT_BLOCKED';
  }
  if (msg.includes('535') || msg.includes('AUTH') || msg.includes('INVALID LOGIN')) {
    return 'SMTP_AUTH_FAILED';
  }
  return 'DELIVERY_ERROR';
}

function extractEmailAddress(rawFrom: string): string {
  const match = rawFrom.match(/<([^>]+)>/);
  return (match?.[1] || rawFrom).trim();
}

export function normalizeEmail(rawEmail: string): string {
  return rawEmail.trim().toLowerCase();
}

function generateSixDigitOtp(): string {
  return String(crypto.randomInt(100000, 1000000));
}

function hashOtp(email: string, otp: string): string {
  return sha256Hex(`${normalizeEmail(email)}:${otp.trim()}`);
}

function timingSafeHexMatch(aHex: string, bHex: string): boolean {
  const aBuf = Buffer.from(aHex, 'utf8');
  const bBuf = Buffer.from(bHex, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

async function sendOtpEmail(
  recipientEmail: string,
  recipientName: string | null,
  otp: string,
  expiryMinutes: number,
): Promise<{ sent: boolean; channel?: string; failureCode?: string }> {
  if (!isEmailDeliveryConfigured()) {
    return { sent: false, failureCode: 'NOT_CONFIGURED' };
  }

  const greeting = recipientName ? `Hi ${recipientName},` : 'Hey Athlete,';
  const subject = `${otp} is your Bruno AI password reset code`;
  const text = `${greeting}\n\nYour Bruno AI Gym Buddy password reset code is: ${otp}\n\nIt expires in ${expiryMinutes} minutes.`;
  const html = `
    <div style="font-family:Inter,Segoe UI,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;background:#fffaf5;border:1px solid #f2e4d8;border-radius:16px;color:#1f2937;">
      <div style="font-size:13px;font-weight:800;letter-spacing:0.8px;color:#f06a28;text-transform:uppercase;margin-bottom:8px;">Bruno AI Gym Buddy</div>
      <h2 style="margin:0 0 12px;font-size:20px;color:#111827;">Your Password Reset Code</h2>
      <p style="margin:0 0 18px;font-size:14px;line-height:1.5;color:#4b5563;">${greeting} use the 6-digit verification code below to reset your password. This code expires in <strong>${expiryMinutes} minutes</strong>.</p>
      <div style="background:#111827;color:#ffffff;font-size:28px;font-weight:800;letter-spacing:8px;text-align:center;padding:16px 20px;border-radius:12px;margin-bottom:18px;">${otp}</div>
      <p style="margin:0;font-size:12px;color:#6b7280;">If you did not request a password reset, you can safely ignore this email.</p>
    </div>
  `.trim();

  let lastFailure: string | undefined;

  // 1. Optional HTTPS Mail Webhook (e.g. Google Apps Script Gmail sender over port 443)
  if (env.MAIL_WEBHOOK_URL?.trim()) {
    try {
      const res = await fetch(env.MAIL_WEBHOOK_URL.trim(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: recipientEmail, subject, text, html, otp }),
        signal: AbortSignal.timeout(9000),
      });
      if (res.ok) {
        return { sent: true, channel: 'webhook' };
      }
      lastFailure = `WEBHOOK_HTTP_${res.status}`;
      console.warn('[OtpService] Mail webhook failed with status:', res.status);
    } catch (err) {
      lastFailure = classifyEmailError(err);
      console.warn('[OtpService] Mail webhook error:', err instanceof Error ? err.message : String(err));
    }
  }

  // 2. Brevo Transactional HTTPS API (works over port 443 with single verified Gmail sender)
  if (env.BREVO_API_KEY?.trim()) {
    try {
      const senderEmail = extractEmailAddress(
        env.SMTP_FROM || env.SMTP_USER || env.EMAIL_FROM,
      );
      const res = await fetch(BREVO_URL, {
        method: 'POST',
        headers: {
          'api-key': env.BREVO_API_KEY.trim(),
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { name: 'Bruno AI', email: senderEmail },
          to: [{ email: recipientEmail, ...(recipientName ? { name: recipientName } : {}) }],
          subject,
          htmlContent: html,
          textContent: text,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        return { sent: true, channel: 'brevo' };
      }
      lastFailure = `BREVO_HTTP_${res.status}`;
      console.warn('[OtpService] Brevo email delivery failed with status:', res.status);
    } catch (err) {
      lastFailure = classifyEmailError(err);
      console.warn('[OtpService] Brevo email delivery error:', err instanceof Error ? err.message : String(err));
    }
  }

  // 3. Direct SMTP (tries configured port, then 587 STARTTLS if initial port is blocked/times out)
  if (env.SMTP_USER?.trim() && env.SMTP_PASS?.trim()) {
    const smtpFrom = env.SMTP_FROM || `Bruno AI <${env.SMTP_USER.trim()}>`;
    const attempts =
      env.SMTP_PORT === 587
        ? [{ port: 587, secure: false }]
        : [
            { port: env.SMTP_PORT, secure: env.SMTP_SECURE },
            { port: 587, secure: false },
          ];
    for (const attempt of attempts) {
      try {
        const transporter = nodemailer.createTransport({
          host: env.SMTP_HOST,
          port: attempt.port,
          secure: attempt.secure,
          auth: {
            user: env.SMTP_USER.trim(),
            pass: env.SMTP_PASS.replace(/\s+/g, ''),
          },
          connectionTimeout: 4500,
          greetingTimeout: 4500,
          socketTimeout: 7000,
        });
        await transporter.sendMail({
          from: smtpFrom,
          to: recipientEmail,
          subject,
          text,
          html,
        });
        return { sent: true, channel: 'smtp' };
      } catch (err) {
        lastFailure = classifyEmailError(err);
        console.warn(
          `[OtpService] SMTP (${env.SMTP_HOST}:${attempt.port}) delivery error:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  // 4. Resend API (when using a verified domain on Resend)
  if (env.RESEND_API_KEY?.trim()) {
    try {
      const res = await fetch(RESEND_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: env.EMAIL_FROM,
          to: [recipientEmail],
          subject,
          html,
          text,
        }),
        signal: AbortSignal.timeout(7000),
      });

      if (res.ok) {
        return { sent: true, channel: 'resend' };
      }
      lastFailure = `RESEND_HTTP_${res.status}`;
      console.warn('[OtpService] Resend email delivery failed with status:', res.status);
    } catch (err) {
      lastFailure = classifyEmailError(err);
      console.warn('[OtpService] Resend email delivery error:', err instanceof Error ? err.message : String(err));
    }
  }

  return { sent: false, failureCode: lastFailure || 'DELIVERY_FAILED' };
}

async function sendEphemeralPushOtp(
  userId: string,
  otp: string,
  expiryMinutes: number,
): Promise<boolean> {
  try {
    const [settings] = await db
      .select()
      .from(notificationSettings)
      .where(eq(notificationSettings.userId, userId))
      .limit(1);

    const tokens = Array.isArray(settings?.expoPushTokensJson)
      ? settings.expoPushTokensJson
      : [];
    const allTokens = tokens
      .map((entry) => entry.token)
      .filter((t) => typeof t === 'string' && t.trim().length >= 20);
    const expoTokens = allTokens.filter(isExpoPushToken);
    const fcmTokens = allTokens.filter((t) => !isExpoPushToken(t));

    if (!settings?.pushEnabled || allTokens.length === 0) {
      return false;
    }

    let sentAny = false;
    const otpTitle = 'Bruno AI Password Reset Code';
    const otpBody = `Your 6-digit reset OTP is ${otp}. Valid for ${expiryMinutes} minutes.`;

    if (fcmTokens.length > 0) {
      const fcmRes = await sendFcmMulticast(fcmTokens, {
        title: otpTitle,
        body: otpBody,
        data: { type: 'password_reset_otp' },
      });
      if (fcmRes.sent) sentAny = true;
    }

    if (expoTokens.length > 0) {
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Accept-encoding': 'gzip, deflate',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(
          expoTokens.map((to) => ({
            to,
            sound: 'default',
            title: otpTitle,
            body: otpBody,
            data: { type: 'password_reset_otp' },
            priority: 'high',
            channelId: 'bruno-default',
          })),
        ),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) sentAny = true;
    }

    return sentAny;
  } catch {
    return false;
  }
}

export interface RequestOtpResult {
  accepted: boolean;
  emailSent: boolean;
  pushSent: boolean;
  emailDeliveryConfigured: boolean;
  emailFailureCode?: string;
  expiresInMinutes: number;
  devOtp?: string;
}

/**
 * Generates and dispatches a 6-digit password reset OTP for an active user.
 * Always returns accepted=true to avoid account enumeration.
 */
export async function requestPasswordResetOtp(rawEmail: string): Promise<RequestOtpResult> {
  const email = normalizeEmail(rawEmail);

  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
    })
    .from(users)
    .where(and(sql`lower(${users.email}) = ${email}`, isNull(users.deletedAt)))
    .limit(1);

  if (!user) {
    return {
      accepted: true,
      emailSent: false,
      pushSent: false,
      emailDeliveryConfigured: isEmailDeliveryConfigured(),
      expiresInMinutes: env.OTP_EXPIRY_MINUTES,
    };
  }

  const otp = generateSixDigitOtp();
  const otpHash = hashOtp(email, otp);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + env.OTP_EXPIRY_MINUTES * 60 * 1000);

  await db.transaction(async (tx) => {
    await tx
      .update(passwordResetOtps)
      .set({ usedAt: now })
      .where(and(eq(passwordResetOtps.userId, user.id), isNull(passwordResetOtps.usedAt)));

    await tx.insert(passwordResetOtps).values({
      userId: user.id,
      email,
      otpHash,
      expiresAt,
      attempts: 0,
      createdAt: now,
    });
  });

  const emailRes = await sendOtpEmail(email, user.name, otp, env.OTP_EXPIRY_MINUTES);
  const emailSent = emailRes.sent;
  const pushSent = !emailSent
    ? await sendEphemeralPushOtp(user.id, otp, env.OTP_EXPIRY_MINUTES)
    : false;

  if (!emailSent && !pushSent) {
    console.info(
      JSON.stringify({
        event: 'password_reset_otp_created',
        userId: user.id,
        channel: 'none_configured',
        emailFailureCode: emailRes.failureCode,
        expiresAt: expiresAt.toISOString(),
      }),
    );
  }

  return {
    accepted: true,
    emailSent,
    pushSent,
    emailDeliveryConfigured: isEmailDeliveryConfigured(),
    ...(emailRes.failureCode ? { emailFailureCode: emailRes.failureCode } : {}),
    expiresInMinutes: env.OTP_EXPIRY_MINUTES,
    ...(env.NODE_ENV !== 'production' ? { devOtp: otp } : {}),
  };
}

type OtpRow = typeof passwordResetOtps.$inferSelect;

async function validateLatestOtpRow(
  rawEmail: string,
  rawOtp: string,
): Promise<
  | { ok: true; email: string; latest: OtpRow }
  | { ok: false; reason: string }
> {
  const email = normalizeEmail(rawEmail);
  const otp = rawOtp.trim();

  const [latest] = await db
    .select()
    .from(passwordResetOtps)
    .where(and(eq(passwordResetOtps.email, email), isNull(passwordResetOtps.usedAt)))
    .orderBy(desc(passwordResetOtps.createdAt))
    .limit(1);

  if (!latest) {
    return { ok: false, reason: 'Invalid or expired verification code.' };
  }

  if (latest.expiresAt.getTime() <= Date.now()) {
    return { ok: false, reason: 'Verification code has expired. Request a new code.' };
  }

  if (latest.attempts >= MAX_OTP_ATTEMPTS) {
    return { ok: false, reason: 'Too many invalid attempts. Please request a new code.' };
  }

  const expectedHash = hashOtp(email, otp);
  if (!timingSafeHexMatch(expectedHash, latest.otpHash)) {
    const nextAttempts = latest.attempts + 1;
    await db
      .update(passwordResetOtps)
      .set({ attempts: nextAttempts })
      .where(eq(passwordResetOtps.id, latest.id));

    return {
      ok: false,
      reason:
        nextAttempts >= MAX_OTP_ATTEMPTS
          ? 'Too many invalid attempts. Please request a new code.'
          : 'Invalid verification code.',
    };
  }

  return { ok: true, email, latest };
}

export async function verifyPasswordResetOtp(
  rawEmail: string,
  rawOtp: string,
): Promise<{ valid: boolean; reason?: string }> {
  const check = await validateLatestOtpRow(rawEmail, rawOtp);
  if (!check.ok) {
    return { valid: false, reason: check.reason };
  }

  await db
    .update(passwordResetOtps)
    .set({ verifiedAt: new Date() })
    .where(eq(passwordResetOtps.id, check.latest.id));

  return { valid: true };
}

export async function resetPasswordWithOtp(
  rawEmail: string,
  rawOtp: string,
  newPassword: string,
): Promise<{ success: boolean; reason?: string }> {
  const check = await validateLatestOtpRow(rawEmail, rawOtp);
  if (!check.ok) {
    return { success: false, reason: check.reason };
  }

  const newPasswordHash = await hashPassword(newPassword);
  const now = new Date();

  const updated = await db.transaction(async (tx) => {
    const [consumed] = await tx
      .update(passwordResetOtps)
      .set({ usedAt: now, verifiedAt: check.latest.verifiedAt ?? now })
      .where(and(eq(passwordResetOtps.id, check.latest.id), isNull(passwordResetOtps.usedAt)))
      .returning({ id: passwordResetOtps.id, userId: passwordResetOtps.userId });

    if (!consumed) {
      return null;
    }

    await tx
      .update(users)
      .set({ passwordHash: newPasswordHash, updatedAt: now })
      .where(and(eq(users.id, consumed.userId), isNull(users.deletedAt)));

    return consumed;
  });

  if (!updated) {
    return { success: false, reason: 'Verification code has already been used.' };
  }

  await revokeAllSessionsForUser(updated.userId);
  return { success: true };
}
