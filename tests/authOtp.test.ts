import { describe, expect, it } from 'vitest';
import { isEmailDeliveryConfigured, normalizeEmail } from '../src/auth/otpService.js';

describe('auth otp helpers', () => {
  it('normalizes email casing and surrounding whitespace', () => {
    expect(normalizeEmail('  Athlete.User+1@Example.COM  ')).toBe('athlete.user+1@example.com');
  });

  it('detects email delivery configuration for SMTP, Brevo, or Resend', () => {
    expect(isEmailDeliveryConfigured({})).toBe(false);
    expect(isEmailDeliveryConfigured({ SMTP_USER: 'me@gmail.com' })).toBe(false);
    expect(isEmailDeliveryConfigured({ SMTP_USER: 'me@gmail.com', SMTP_PASS: 'apppass' })).toBe(true);
    expect(isEmailDeliveryConfigured({ BREVO_API_KEY: 'xkeysib-123' })).toBe(true);
    expect(isEmailDeliveryConfigured({ RESEND_API_KEY: 're_123' })).toBe(true);
  });
});
