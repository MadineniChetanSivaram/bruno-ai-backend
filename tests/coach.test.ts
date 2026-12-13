import { describe, expect, it } from 'vitest';
import {
  classifyQuery,
  COACH_MODEL,
  normalizeUuidParam,
} from '../src/modules/coach/coach.service.js';
import { COACH_TOOLS, computeBmiCategory } from '../src/modules/coach/coach.tools.js';

describe('coach service', () => {
  it('uses fast current Gemini 3.5 Flash-Lite model', () => {
    expect(COACH_MODEL).toBe('gemini-3.5-flash-lite');
  });

  it('safely normalizes activeSessionId UUIDs and rejects local fallback IDs', () => {
    expect(normalizeUuidParam('c647fc1d-8f78-4d18-a48d-a4eb4f878da2')).toBe(
      'c647fc1d-8f78-4d18-a48d-a4eb4f878da2',
    );
    expect(normalizeUuidParam('  C647FC1D-8F78-4D18-A48D-A4EB4F878DA2  ')).toBe(
      'C647FC1D-8F78-4D18-A48D-A4EB4F878DA2',
    );
    expect(normalizeUuidParam('session_w1_d1')).toBeNull();
    expect(normalizeUuidParam('')).toBeNull();
    expect(normalizeUuidParam(undefined)).toBeNull();
    expect(normalizeUuidParam(12345)).toBeNull();
  });

  it('classifies coaching queries accurately', () => {
    expect(classifyQuery('The bench is busy, swap my exercise')).toBe('swap');
    expect(classifyQuery('Should I increase weight on squats?')).toBe('overload');
    expect(classifyQuery('Calculate my BMI for 75kg 175cm')).toBe('overload');
    expect(classifyQuery('Give me form cues to protect my shoulder')).toBe('form');
    expect(classifyQuery('I feel fatigued, do I need a deload?')).toBe('recovery');
    expect(classifyQuery('Hello Bruno!')).toBe('general');
  });

  it('exposes full-app tool definitions and computes BMI categories accurately', () => {
    const toolNames = new Set(COACH_TOOLS.map((t) => t.name));
    expect(toolNames.has('set_day_workout_routine')).toBe(true);
    expect(toolNames.has('regenerate_workout_program')).toBe(true);
    expect(toolNames.has('update_weekly_schedule')).toBe(true);
    expect(toolNames.has('calculate_and_log_bmi')).toBe(true);
    expect(toolNames.has('get_weight_and_bmi_analysis')).toBe(true);
    expect(toolNames.has('update_diet_plan')).toBe(true);
    expect(toolNames.has('manage_gym_profile')).toBe(true);
    expect(toolNames.has('manage_notifications')).toBe(true);
    expect(toolNames.has('complete_workout_session')).toBe(true);
    expect(toolNames.has('control_app_ui')).toBe(true);

    expect(computeBmiCategory(17.9)).toBe('underweight');
    expect(computeBmiCategory(22.4)).toBe('normal');
    expect(computeBmiCategory(27.0)).toBe('overweight');
    expect(computeBmiCategory(31.5)).toBe('obese');
  });
});
