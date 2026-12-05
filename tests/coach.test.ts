import { describe, expect, it } from 'vitest';
import { classifyQuery, COACH_MODEL } from '../src/modules/coach/coach.service.js';

describe('coach service', () => {
  it('uses fast current Gemini 3.5 Flash-Lite model', () => {
    expect(COACH_MODEL).toBe('gemini-3.5-flash-lite');
  });

  it('classifies coaching queries accurately', () => {
    expect(classifyQuery('The bench is busy, swap my exercise')).toBe('swap');
    expect(classifyQuery('Should I increase weight on squats?')).toBe('overload');
    expect(classifyQuery('Give me form cues to protect my shoulder')).toBe('form');
    expect(classifyQuery('I feel fatigued, do I need a deload?')).toBe('recovery');
    expect(classifyQuery('Hello Bruno!')).toBe('general');
  });
});
