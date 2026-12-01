import { describe, expect, it } from 'vitest';
import {
  calculateStartingWeight,
  getSplitPlanForDays,
  isEquipmentAvailable,
  isSafeFromInjuries,
  parseUpperRepBound,
  roundToPlateIncrement,
} from '../src/services/biomechanics.js';

describe('biomechanics service', () => {
  it('filters equipment accurately based on gym hardware', () => {
    const homeGym = {
      environmentType: 'home' as const,
      maxDumbbellWeightKg: 20,
      hasBarbell: false,
      hasSquatRack: false,
      hasCableStack: false,
      hasSmithMachine: false,
      hasPullupBar: true,
      hasDumbbells: true,
    };

    expect(isEquipmentAvailable('dumbbell', homeGym)).toBe(true);
    expect(isEquipmentAvailable('bodyweight', homeGym)).toBe(true);
    expect(isEquipmentAvailable('pullup_bar', homeGym)).toBe(true);
    expect(isEquipmentAvailable('barbell', homeGym)).toBe(false);
    expect(isEquipmentAvailable('cable', homeGym)).toBe(false);
    expect(isEquipmentAvailable('machine', homeGym)).toBe(false);
  });

  it('excludes exercises matching active joint contraindications', () => {
    expect(isSafeFromInjuries(['lower_back', 'knee'], ['knee'])).toBe(false);
    expect(isSafeFromInjuries(['shoulder'], ['knee'])).toBe(true);
    expect(isSafeFromInjuries(['shoulder'], [])).toBe(true);
  });

  it('rounds loads to 2.5 kg plate increments and parses rep bounds', () => {
    expect(roundToPlateIncrement(41.3)).toBe(42.5);
    expect(roundToPlateIncrement(1)).toBe(2.5);
    expect(parseUpperRepBound('8 - 10')).toBe(10);
    expect(parseUpperRepBound('12')).toBe(12);
  });

  it('calculates starting weights respecting goal and experience', () => {
    const commercial = {
      hasBarbell: true,
      hasSquatRack: true,
      maxDumbbellWeightKg: 50,
    };
    const beginnerFitness = calculateStartingWeight(
      { isCompound: true, primaryMuscleGroup: 'quads' },
      commercial,
      'fitness',
      'beginner',
    );
    const advancedStrength = calculateStartingWeight(
      { isCompound: true, primaryMuscleGroup: 'quads' },
      commercial,
      'strength',
      'advanced',
    );
    expect(advancedStrength).toBeGreaterThan(beginnerFitness);
  });

  it('generates valid split templates for 3-6 days', () => {
    expect(getSplitPlanForDays(3).templates).toHaveLength(3);
    expect(getSplitPlanForDays(4).splitType).toBe('Upper/Lower');
    expect(getSplitPlanForDays(5).templates).toHaveLength(5);
    expect(getSplitPlanForDays(6).splitType).toBe('Push/Pull/Legs');
  });
});
