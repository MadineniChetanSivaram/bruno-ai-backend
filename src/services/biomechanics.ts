import type { InferSelectModel } from 'drizzle-orm';
import type { exercises, gymProfiles } from '../db/schema.js';

export type GymProfileRow = InferSelectModel<typeof gymProfiles>;
export type ExerciseRow = InferSelectModel<typeof exercises>;

export function isEquipmentAvailable(
  requiredEquipment: string,
  gym: Pick<
    GymProfileRow,
    | 'environmentType'
    | 'maxDumbbellWeightKg'
    | 'hasBarbell'
    | 'hasSquatRack'
    | 'hasCableStack'
    | 'hasSmithMachine'
    | 'hasPullupBar'
    | 'hasDumbbells'
  >,
): boolean {
  switch (requiredEquipment) {
    case 'barbell':
      return gym.hasBarbell || gym.hasSquatRack;
    case 'cable':
      return gym.hasCableStack;
    case 'smith_machine':
      return gym.hasSmithMachine;
    case 'pullup_bar':
      return gym.hasPullupBar;
    case 'dumbbell':
      return gym.hasDumbbells && (gym.maxDumbbellWeightKg ?? 20) > 0;
    case 'machine':
      return gym.environmentType === 'commercial';
    case 'bodyweight':
      return true;
    default:
      return true;
  }
}

export function isSafeFromInjuries(
  contraindicatedInjuries: string[],
  activeJointAreas: string[],
): boolean {
  if (!activeJointAreas.length) return true;
  return !contraindicatedInjuries.some((inj) => activeJointAreas.includes(inj));
}

export function calculateStartingWeight(
  exercise: Pick<ExerciseRow, 'isCompound' | 'primaryMuscleGroup'>,
  gym: Pick<GymProfileRow, 'hasBarbell' | 'hasSquatRack' | 'maxDumbbellWeightKg'>,
  goal: 'strength' | 'muscle' | 'fitness' | 'recomp' = 'strength',
  experience: 'beginner' | 'intermediate' | 'advanced' = 'intermediate',
): number {
  const maxDb = gym.maxDumbbellWeightKg ?? 25;
  const hasBar = gym.hasBarbell || gym.hasSquatRack;
  let baseWeight = 20;

  if (exercise.isCompound) {
    if (
      exercise.primaryMuscleGroup === 'quads' ||
      exercise.primaryMuscleGroup === 'hamstrings'
    ) {
      baseWeight = hasBar ? 60 : Math.min(30, maxDb);
    } else if (
      exercise.primaryMuscleGroup === 'chest' ||
      exercise.primaryMuscleGroup === 'back'
    ) {
      baseWeight = hasBar ? 45 : Math.min(22.5, maxDb);
    } else if (exercise.primaryMuscleGroup === 'shoulders') {
      baseWeight = hasBar ? 30 : Math.min(16, maxDb);
    }
  } else {
    baseWeight =
      exercise.primaryMuscleGroup === 'calves' ? 40 : Math.min(12, maxDb);
  }

  const expMultiplier =
    experience === 'beginner' ? 0.8 : experience === 'advanced' ? 1.25 : 1.0;
  const goalMultiplier =
    goal === 'strength' ? 1.15 : goal === 'fitness' ? 0.85 : 1.0;

  return Math.max(
    2.5,
    Math.round((baseWeight * expMultiplier * goalMultiplier) / 2.5) * 2.5,
  );
}

export function roundToPlateIncrement(weightKg: number): number {
  return Math.max(2.5, Math.round(weightKg / 2.5) * 2.5);
}

export function parseUpperRepBound(targetReps: string): number {
  const parts = String(targetReps)
    .split(/[-–—]/)
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => !Number.isNaN(n));
  if (parts.length === 0) return 10;
  return parts[parts.length - 1];
}

export interface SplitTemplate {
  routineKey: string;
  name: string;
  splitCategory: 'Push' | 'Pull' | 'Legs' | 'Upper' | 'Lower' | 'Full Body';
  muscles: string[];
}

export function getSplitPlanForDays(daysPerWeek: number): {
  splitType: 'Push/Pull/Legs' | 'Upper/Lower' | 'Full Body';
  templates: SplitTemplate[];
  weeklySchedule: Record<number, string>;
} {
  if (daysPerWeek === 4) {
    return {
      splitType: 'Upper/Lower',
      templates: [
        {
          routineKey: 'upper',
          name: 'Upper Body Power & Hypertrophy',
          splitCategory: 'Upper',
          muscles: ['chest', 'back', 'shoulders', 'biceps', 'triceps', 'chest'],
        },
        {
          routineKey: 'lower',
          name: 'Lower Body Strength & Quads',
          splitCategory: 'Lower',
          muscles: ['quads', 'hamstrings', 'calves', 'core', 'quads', 'hamstrings'],
        },
        {
          routineKey: 'upper',
          name: 'Upper Body Aesthetics & Pump',
          splitCategory: 'Upper',
          muscles: ['back', 'chest', 'shoulders', 'triceps', 'biceps', 'shoulders'],
        },
        {
          routineKey: 'lower',
          name: 'Lower Body Posterior Chain',
          splitCategory: 'Lower',
          muscles: ['hamstrings', 'quads', 'calves', 'core', 'hamstrings', 'quads'],
        },
      ],
      weeklySchedule: {
        0: 'upper',
        1: 'lower',
        2: 'rest',
        3: 'upper',
        4: 'lower',
        5: 'rest',
        6: 'rest',
      },
    };
  }

  if (daysPerWeek === 3) {
    return {
      splitType: 'Full Body',
      templates: [
        {
          routineKey: 'push',
          name: 'Push: Chest, Shoulders & Triceps',
          splitCategory: 'Push',
          muscles: ['chest', 'shoulders', 'triceps', 'chest', 'shoulders', 'core'],
        },
        {
          routineKey: 'pull',
          name: 'Pull: Back, Rear Delts & Biceps',
          splitCategory: 'Pull',
          muscles: ['back', 'biceps', 'back', 'shoulders', 'biceps', 'core'],
        },
        {
          routineKey: 'legs',
          name: 'Legs: Quads, Hamstrings & Calves',
          splitCategory: 'Legs',
          muscles: ['quads', 'hamstrings', 'calves', 'quads', 'hamstrings', 'core'],
        },
      ],
      weeklySchedule: {
        0: 'push',
        1: 'rest',
        2: 'pull',
        3: 'rest',
        4: 'legs',
        5: 'rest',
        6: 'rest',
      },
    };
  }

  if (daysPerWeek === 5) {
    return {
      splitType: 'Push/Pull/Legs',
      templates: [
        {
          routineKey: 'push',
          name: 'Push: Chest & Triceps',
          splitCategory: 'Push',
          muscles: ['chest', 'shoulders', 'triceps', 'chest', 'shoulders', 'triceps'],
        },
        {
          routineKey: 'pull',
          name: 'Pull: Back & Biceps',
          splitCategory: 'Pull',
          muscles: ['back', 'biceps', 'back', 'shoulders', 'biceps', 'core'],
        },
        {
          routineKey: 'legs',
          name: 'Legs: Squat & Posterior Focus',
          splitCategory: 'Legs',
          muscles: ['quads', 'hamstrings', 'calves', 'quads', 'hamstrings', 'core'],
        },
        {
          routineKey: 'upper',
          name: 'Upper Body Power',
          splitCategory: 'Upper',
          muscles: ['chest', 'back', 'shoulders', 'biceps', 'triceps', 'chest'],
        },
        {
          routineKey: 'lower',
          name: 'Lower Body Athletic & Core',
          splitCategory: 'Lower',
          muscles: ['hamstrings', 'quads', 'calves', 'core', 'quads', 'hamstrings'],
        },
      ],
      weeklySchedule: {
        0: 'push',
        1: 'pull',
        2: 'legs',
        3: 'rest',
        4: 'upper',
        5: 'lower',
        6: 'rest',
      },
    };
  }

  return {
    splitType: 'Push/Pull/Legs',
    templates: [
      {
        routineKey: 'push',
        name: 'Push Strength & Hypertrophy',
        splitCategory: 'Push',
        muscles: ['chest', 'shoulders', 'triceps', 'chest', 'shoulders', 'triceps'],
      },
      {
        routineKey: 'pull',
        name: 'Pull Strength & Width',
        splitCategory: 'Pull',
        muscles: ['back', 'biceps', 'back', 'shoulders', 'biceps', 'core'],
      },
      {
        routineKey: 'legs',
        name: 'Legs Heavy Squat & Glutes',
        splitCategory: 'Legs',
        muscles: ['quads', 'hamstrings', 'calves', 'quads', 'hamstrings', 'core'],
      },
      {
        routineKey: 'push',
        name: 'Push Volume & Shoulders',
        splitCategory: 'Push',
        muscles: ['shoulders', 'chest', 'triceps', 'chest', 'shoulders', 'triceps'],
      },
      {
        routineKey: 'pull',
        name: 'Pull Thickness & Arms',
        splitCategory: 'Pull',
        muscles: ['back', 'biceps', 'back', 'biceps', 'shoulders', 'core'],
      },
      {
        routineKey: 'legs',
        name: 'Legs Hinge & Conditioning',
        splitCategory: 'Legs',
        muscles: ['hamstrings', 'quads', 'calves', 'core', 'hamstrings', 'quads'],
      },
    ],
    weeklySchedule: {
      0: 'push',
      1: 'pull',
      2: 'legs',
      3: 'push',
      4: 'pull',
      5: 'legs',
      6: 'rest',
    },
  };
}
