import { describe, expect, it } from 'vitest';
import { normalizeEmail } from '../src/auth/otpService.js';

describe('auth otp helpers', () => {
  it('normalizes email casing and surrounding whitespace', () => {
    expect(normalizeEmail('  Athlete.User+1@Example.COM  ')).toBe('athlete.user+1@example.com');
  });
});
