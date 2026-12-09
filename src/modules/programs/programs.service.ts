import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { db } from '../../db/connection.js';
import {
  constraints,
  exercises,
  gymProfiles,
  programs,
  routineExercises,
  routines,
  users,
} from '../../db/schema.js';
import {
  calculateStartingWeight,
  type ExerciseRow,
  getSplitPlanForDays,
  type GymProfileRow,
  isEquipmentAvailable,
  isSafeFromInjuries,
} from '../../services/biomechanics.js';

export interface ProgramHydrated {
  id: string;
  name: string;
  totalWeeks: number;
  currentWeek: number;
  splitType: 'Push/Pull/Legs' | 'Upper/Lower' | 'Full Body';
  isDeloadWeek: boolean;
  gymProfileId: string | null;
  goal: string;
  sessions: {
    id: string;
    weekNumber: number;
    dayNumber: number;
    routineKey: string;
    splitName: string;
    splitCategory: string;
    estimatedDurationMin: number;
    isCompleted: boolean;
    completedAt?: string;
    userRpeRating?: number;
    jointSoreness?: string;
    sessionNotes?: string;
    exercises: {
      id: string;
      exerciseId: string;
      name: string;
      primaryMuscle: string;
      movementPattern: string;
      requiredEquipment: string;
      targetSets: number;
      targetReps: string;
      targetWeightKg: number;
      targetRpe: number;
      cueNote: string;
      isCompleted: boolean;
      actualWeightKg?: number;
      actualRepsAchieved?: number;
      image?: string | null;
      gifUrl?: string | null;
      cdnImageUrl?: string | null;
      cdnGifUrl?: string | null;
      instructionSteps?: string[];
    }[];
  }[];
}

export async function getUserActiveGymAndConstraints(
  userId: string,
  requestedGymProfileId?: string | null,
): Promise<{ gym: GymProfileRow; activeJoints: string[] }> {
  const [gyms, activeConstraints] = await Promise.all([
    db
      .select()
      .from(gymProfiles)
      .where(and(eq(gymProfiles.userId, userId), isNull(gymProfiles.deletedAt)))
      .orderBy(desc(gymProfiles.isDefault), desc(gymProfiles.createdAt)),
    db
      .select()
      .from(constraints)
      .where(
        and(
          eq(constraints.userId, userId),
          eq(constraints.isActive, true),
          isNull(constraints.deletedAt),
        ),
      ),
  ]);

  let gym = requestedGymProfileId
    ? gyms.find((g) => g.id === requestedGymProfileId)
    : gyms.find((g) => g.isDefault) || gyms[0];

  if (!gym) {
    const [created] = await db
      .insert(gymProfiles)
      .values({
        userId,
        name: 'Metropolis Commercial Gym',
        environmentType: 'commercial',
        maxDumbbellWeightKg: 50,
        hasBarbell: true,
        hasSquatRack: true,
        hasBench: true,
        hasCableStack: true,
        hasSmithMachine: true,
        hasPullupBar: true,
        hasAdjustableBench: true,
        hasDumbbells: true,
        isDefault: true,
      })
      .returning();
    gym = created;
  }

  return {
    gym,
    activeJoints: Array.from(new Set(activeConstraints.map((c) => c.jointArea))),
  };
}

export async function hydrateProgram(programId: string): Promise<ProgramHydrated | null> {
  const [prog] = await db
    .select()
    .from(programs)
    .where(and(eq(programs.id, programId), isNull(programs.deletedAt)))
    .limit(1);

  if (!prog) return null;

  const routineRows = await db
    .select()
    .from(routines)
    .where(eq(routines.programId, prog.id))
    .orderBy(asc(routines.weekNumber), asc(routines.dayNumber));

  const routineIds = routineRows.map((r) => r.id);
  const rxRows =
    routineIds.length > 0
      ? await db
          .select({
            rx: routineExercises,
            ex: exercises,
          })
          .from(routineExercises)
          .innerJoin(exercises, eq(routineExercises.exerciseId, exercises.id))
          .where(inArray(routineExercises.routineId, routineIds))
          .orderBy(asc(routineExercises.sortOrder), asc(routineExercises.createdAt))
      : [];

  const rxByRoutine = new Map<string, ProgramHydrated['sessions'][number]['exercises']>();
  for (const { rx, ex } of rxRows) {
    const list = rxByRoutine.get(rx.routineId) || [];
    list.push({
      id: rx.id,
      exerciseId: ex.id,
      name: ex.name,
      primaryMuscle: ex.primaryMuscleGroup,
      movementPattern: ex.movementPattern,
      requiredEquipment: ex.requiredEquipment,
      targetSets: rx.targetSets,
      targetReps: rx.targetReps,
      targetWeightKg: rx.targetWeightKg,
      targetRpe: rx.targetRpe,
      cueNote: rx.cueNote,
      isCompleted: rx.isCompleted,
      actualWeightKg: rx.actualWeightKg ?? undefined,
      actualRepsAchieved: rx.actualRepsAchieved ?? undefined,
      image: ex.image,
      gifUrl: ex.gifUrl,
      cdnImageUrl: ex.cdnImageUrl,
      cdnGifUrl: ex.cdnGifUrl,
      instructionSteps: ex.instructionSteps,
    });
    rxByRoutine.set(rx.routineId, list);
  }

  return {
    id: prog.id,
    name: prog.name,
    totalWeeks: prog.totalWeeks,
    currentWeek: prog.currentWeek,
    splitType: prog.splitType,
    isDeloadWeek: prog.isDeloadWeek,
    gymProfileId: prog.gymProfileId,
    goal: prog.goal,
    sessions: routineRows.map((r) => ({
      id: r.id,
      weekNumber: r.weekNumber,
      dayNumber: r.dayNumber,
      routineKey: r.routineKey,
      splitName: r.splitName,
      splitCategory: r.splitCategory,
      estimatedDurationMin: r.estimatedDurationMin,
      isCompleted: r.isCompleted,
      completedAt: r.completedAt ? r.completedAt.toISOString() : undefined,
      userRpeRating: r.userRpeRating ?? undefined,
      jointSoreness: r.jointSoreness ?? undefined,
      sessionNotes: r.sessionNotes ?? undefined,
      exercises: rxByRoutine.get(r.id) || [],
    })),
  };
}

export async function generateProgramForUser(params: {
  userId: string;
  gymProfileId?: string | null;
  goal?: 'strength' | 'muscle' | 'fitness' | 'recomp';
  experienceLevel?: 'beginner' | 'intermediate' | 'advanced';
  daysPerWeek?: number;
  sessionDurationMinutes?: number;
  durationWeeks?: number;
  name?: string;
}): Promise<ProgramHydrated | null> {
  const [userRow] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, params.userId), isNull(users.deletedAt)))
    .limit(1);

  if (!userRow) return null;

  const userGoal = params.goal ?? userRow.goal ?? 'strength';
  const userExp = params.experienceLevel ?? userRow.experienceLevel ?? 'intermediate';
  const daysPerWeek = Math.min(6, Math.max(3, params.daysPerWeek ?? userRow.daysPerWeek ?? 4));
  const sessionDuration = params.sessionDurationMinutes ?? userRow.sessionDurationMinutes ?? 45;
  const totalWeeks = Math.min(12, Math.max(1, params.durationWeeks ?? 6));

  const { gym, activeJoints } = await getUserActiveGymAndConstraints(
    params.userId,
    params.gymProfileId,
  );

  const allExercises = await db
    .select()
    .from(exercises)
    .where(or(isNull(exercises.userId), eq(exercises.userId, params.userId)));

  const eligible = allExercises.filter(
    (ex) =>
      isEquipmentAvailable(ex.requiredEquipment, gym) &&
      isSafeFromInjuries(ex.contraindicatedInjuries, activeJoints),
  );

  const poolToPick = eligible.length > 0 ? eligible : allExercises;
  const { splitType, templates, weeklySchedule } = getSplitPlanForDays(daysPerWeek);
  const exerciseLimit = sessionDuration <= 30 ? 4 : sessionDuration <= 45 ? 5 : 6;

  // Deactivate previous programs
  await db
    .update(programs)
    .set({ isActive: false, updatedAt: new Date() })
    .where(and(eq(programs.userId, params.userId), isNull(programs.deletedAt)));

  const programName = params.name?.trim() || `${splitType} Overload Block`;

  const [createdProgram] = await db
    .insert(programs)
    .values({
      userId: params.userId,
      gymProfileId: gym.id,
      name: programName,
      splitType,
      goal: userGoal,
      totalWeeks,
      currentWeek: 1,
      daysPerWeek,
      sessionDurationMinutes: sessionDuration,
      isDeloadWeek: false,
      isActive: true,
    })
    .returning();

  // Persist updated profile defaults & weeklySchedule
  await db
    .update(users)
    .set({
      goal: userGoal,
      experienceLevel: userExp,
      daysPerWeek,
      sessionDurationMinutes: sessionDuration,
      weeklySchedule,
      updatedAt: new Date(),
    })
    .where(eq(users.id, params.userId));

  // Build routines & routine exercises across all weeks, then batch-insert in 2 queries
  const routineRowsToInsert: Array<typeof routines.$inferInsert> = [];
  const rxRowsToInsert: Array<typeof routineExercises.$inferInsert> = [];

  for (let week = 1; week <= totalWeeks; week++) {
    const isDeload = totalWeeks >= 6 && week === totalWeeks;
    const categoryUsedMap = new Map<string, Set<string>>();

    for (let dayIdx = 0; dayIdx < templates.length; dayIdx++) {
      const template = templates[dayIdx];
      if (!categoryUsedMap.has(template.splitCategory)) {
        categoryUsedMap.set(template.splitCategory, new Set<string>());
      }
      const usedInCategory = categoryUsedMap.get(template.splitCategory)!;
      const usedInSession = new Set<string>();

      const routineId = crypto.randomUUID();
      routineRowsToInsert.push({
        id: routineId,
        programId: createdProgram.id,
        userId: params.userId,
        weekNumber: week,
        dayNumber: dayIdx + 1,
        routineKey: template.routineKey,
        splitName: template.name,
        splitCategory: template.splitCategory,
        estimatedDurationMin: sessionDuration,
        isCompleted: false,
      });

      let sortOrder = 0;

      for (const muscle of template.muscles) {
        if (sortOrder >= exerciseLimit) break;

        let candidates = poolToPick
          .filter(
            (e) =>
              e.primaryMuscleGroup === muscle &&
              !usedInSession.has(e.id) &&
              !usedInCategory.has(e.id),
          )
          .sort((a, b) => (b.isCompound ? 1 : 0) - (a.isCompound ? 1 : 0));

        if (candidates.length === 0) {
          candidates = poolToPick
            .filter((e) => e.primaryMuscleGroup === muscle && !usedInSession.has(e.id))
            .sort((a, b) => (b.isCompound ? 1 : 0) - (a.isCompound ? 1 : 0));
        }

        if (candidates.length === 0) continue;

        const exDef: ExerciseRow = candidates[0];
        usedInSession.add(exDef.id);
        usedInCategory.add(exDef.id);

        const prescribed = buildExercisePrescription({
          exercise: exDef,
          gym,
          goal: userGoal,
          experience: userExp,
          week,
          isDeload,
        });

        rxRowsToInsert.push({
          routineId,
          exerciseId: exDef.id,
          userId: params.userId,
          sortOrder: sortOrder++,
          targetSets: prescribed.targetSets,
          targetReps: prescribed.targetReps,
          targetWeightKg: prescribed.targetWeightKg,
          targetRpe: prescribed.targetRpe,
          cueNote: prescribed.cueNote,
          isCompleted: false,
        });
      }
    }
  }

  if (routineRowsToInsert.length > 0) {
    await db.insert(routines).values(routineRowsToInsert);
  }
  if (rxRowsToInsert.length > 0) {
    await db.insert(routineExercises).values(rxRowsToInsert);
  }

  return hydrateProgram(createdProgram.id);
}

type GoalType = 'strength' | 'muscle' | 'fitness' | 'recomp';
type ExpType = 'beginner' | 'intermediate' | 'advanced';

export function buildExercisePrescription(params: {
  exercise: ExerciseRow;
  gym: GymProfileRow;
  goal: GoalType;
  experience: ExpType;
  week?: number;
  isDeload?: boolean;
}): {
  targetWeightKg: number;
  targetSets: number;
  targetReps: string;
  targetRpe: number;
  cueNote: string;
} {
  const { exercise: exDef, gym, goal: userGoal, experience: userExp, week = 1, isDeload = false } =
    params;

  let weight = calculateStartingWeight(exDef, gym, userGoal, userExp);
  if (week > 1 && !isDeload) {
    const weeklyBump =
      exDef.primaryMuscleGroup === 'quads' || exDef.primaryMuscleGroup === 'hamstrings'
        ? 5
        : 2.5;
    weight += weeklyBump * (week - 1);
  } else if (isDeload) {
    weight = Math.max(2.5, Math.round((weight * 0.7) / 2.5) * 2.5);
  }

  let targetReps = `${exDef.defaultRepsMin} - ${exDef.defaultRepsMax}`;
  let targetSets = isDeload ? 2 : exDef.defaultSets;
  let targetRpe = isDeload ? 6.5 : exDef.defaultRpe;
  let customCue = exDef.cueNote;

  if (userGoal === 'strength') {
    targetReps = exDef.isCompound ? '3 - 6' : '6 - 8';
    targetSets = isDeload ? 2 : userExp === 'advanced' ? 5 : userExp === 'intermediate' ? 4 : 3;
    targetRpe = isDeload ? 6.5 : exDef.isCompound ? 9.0 : 8.5;
    if (exDef.isCompound) {
      customCue =
        'Strength focus: Rest 2.5–3 min. Drive explosively, brace core tight, prioritize raw mechanical load.';
    }
  } else if (userGoal === 'muscle') {
    targetReps = exDef.isCompound ? '8 - 10' : '10 - 12';
    targetSets = isDeload ? 2 : userExp === 'advanced' ? 4 : 3;
    targetRpe = isDeload ? 6.5 : 8.0;
    customCue =
      'Hypertrophy focus: 3-second eccentric stretch. Squeeze peak contraction, continuous muscle tension.';
  } else if (userGoal === 'fitness') {
    targetReps = '12 - 15';
    targetSets = isDeload ? 2 : 3;
    targetRpe = isDeload ? 6.0 : 7.5;
    customCue =
      'Endurance & stamina focus: Smooth continuous cadence, 45-60s rest between sets.';
  } else if (userGoal === 'recomp') {
    targetReps = exDef.isCompound ? '6 - 8' : '12 - 15';
    targetSets = isDeload ? 2 : userExp === 'beginner' ? 3 : 4;
    targetRpe = isDeload ? 6.5 : 8.5;
    customCue =
      'Recomp focus: Heavy compound foundation paired with high-lactate hypertrophy finisher.';
  }

  return {
    targetWeightKg: weight,
    targetSets,
    targetReps,
    targetRpe,
    cueNote: customCue,
  };
}

export type DaySplitKey =
  | 'push'
  | 'pull'
  | 'legs'
  | 'upper'
  | 'lower'
  | 'full_body'
  | 'core'
  | 'rest';

const SPLIT_DAY_DEFINITIONS: Record<
  Exclude<DaySplitKey, 'rest'>,
  { name: string; splitCategory: string; muscles: string[] }
> = {
  push: {
    name: 'Push: Chest, Shoulders & Triceps',
    splitCategory: 'Push',
    muscles: ['chest', 'shoulders', 'triceps', 'chest', 'shoulders', 'triceps'],
  },
  pull: {
    name: 'Pull: Back, Rear Delts & Biceps',
    splitCategory: 'Pull',
    muscles: ['back', 'biceps', 'back', 'shoulders', 'biceps', 'core'],
  },
  legs: {
    name: 'Legs: Quads, Hamstrings & Calves',
    splitCategory: 'Legs',
    muscles: ['quads', 'hamstrings', 'calves', 'quads', 'hamstrings', 'core'],
  },
  upper: {
    name: 'Upper Body Power & Hypertrophy',
    splitCategory: 'Upper',
    muscles: ['chest', 'back', 'shoulders', 'biceps', 'triceps', 'chest'],
  },
  lower: {
    name: 'Lower Body Strength & Quads',
    splitCategory: 'Lower',
    muscles: ['quads', 'hamstrings', 'calves', 'core', 'quads', 'hamstrings'],
  },
  full_body: {
    name: 'Full Body Power & Strength',
    splitCategory: 'Full Body',
    muscles: ['quads', 'chest', 'back', 'shoulders', 'hamstrings', 'core'],
  },
  core: {
    name: 'Core, Conditioning & Mobility',
    splitCategory: 'Core',
    muscles: ['core', 'core', 'shoulders', 'back', 'core', 'calves'],
  },
};

/**
 * Updates the weekly schedule for a specific day (0=Mon..6=Sun) AND ensures a matching,
 * uncompleted, injury-safe routine exists with clean exercises for that split.
 */
export async function setDayRoutineForUser(params: {
  userId: string;
  dayIndex: number;
  splitType: DaySplitKey;
  customTitle?: string;
  exerciseQueries?: string[];
}): Promise<{
  weeklySchedule: Record<number, string>;
  program: ProgramHydrated | null;
  routineId: string | null;
  routineName: string;
  exercises: Array<{
    name: string;
    targetSets: number;
    targetReps: string;
    targetWeightKg: number;
  }>;
}> {
  const safeDayIdx = Math.max(0, Math.min(6, Math.round(params.dayIndex)));
  const [userRow] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, params.userId), isNull(users.deletedAt)))
    .limit(1);

  if (!userRow) {
    throw new Error('User not found');
  }

  const nextSchedule: Record<number, string> = {
    0: 'push',
    1: 'rest',
    2: 'pull',
    3: 'rest',
    4: 'legs',
    5: 'rest',
    6: 'rest',
    ...((userRow.weeklySchedule as Record<number, string>) || {}),
    [safeDayIdx]: params.splitType,
  };

  await db
    .update(users)
    .set({ weeklySchedule: nextSchedule, updatedAt: new Date() })
    .where(eq(users.id, params.userId));

  let activeProg = await getActiveProgramForUser(params.userId);
  if (params.splitType === 'rest') {
    return {
      weeklySchedule: nextSchedule,
      program: activeProg,
      routineId: null,
      routineName: 'Rest Day',
      exercises: [],
    };
  }

  if (!activeProg) {
    activeProg = await generateProgramForUser({ userId: params.userId });
  }
  if (!activeProg) {
    throw new Error('Could not load or generate active program');
  }

  const splitDef = SPLIT_DAY_DEFINITIONS[params.splitType];
  const desiredTitle = params.customTitle?.trim() || splitDef.name;
  const userGoal = (userRow.goal || 'strength') as GoalType;
  const userExp = (userRow.experienceLevel || 'intermediate') as ExpType;
  const sessionDuration = userRow.sessionDurationMinutes ?? 45;
  const exerciseLimit = sessionDuration <= 30 ? 4 : sessionDuration <= 45 ? 5 : 6;

  const { gym, activeJoints } = await getUserActiveGymAndConstraints(
    params.userId,
    activeProg.gymProfileId,
  );
  const allExercises = await db
    .select()
    .from(exercises)
    .where(or(isNull(exercises.userId), eq(exercises.userId, params.userId)));

  const eligible = allExercises.filter(
    (ex) =>
      isEquipmentAvailable(ex.requiredEquipment, gym) &&
      isSafeFromInjuries(ex.contraindicatedInjuries, activeJoints),
  );
  const poolToPick = eligible.length > 0 ? eligible : allExercises;

  const chosenExercises: ExerciseRow[] = [];
  const usedIds = new Set<string>();

  if (Array.isArray(params.exerciseQueries) && params.exerciseQueries.length > 0) {
    for (const q of params.exerciseQueries) {
      const lower = String(q || '').toLowerCase().trim();
      if (!lower) continue;
      const found =
        poolToPick.find((e) => e.name.toLowerCase().includes(lower) && !usedIds.has(e.id)) ||
        allExercises.find((e) => e.name.toLowerCase().includes(lower) && !usedIds.has(e.id));
      if (found) {
        usedIds.add(found.id);
        chosenExercises.push(found);
      }
    }
  }

  for (const muscle of splitDef.muscles) {
    if (chosenExercises.length >= exerciseLimit) break;
    const candidates = poolToPick
      .filter((e) => e.primaryMuscleGroup === muscle && !usedIds.has(e.id))
      .sort((a, b) => (b.isCompound ? 1 : 0) - (a.isCompound ? 1 : 0));
    if (candidates[0]) {
      usedIds.add(candidates[0].id);
      chosenExercises.push(candidates[0]);
    }
  }

  const currentWeekSessions = activeProg.sessions.filter(
    (s) => s.weekNumber === activeProg!.currentWeek,
  );

  // Prefer replacing an uncompleted routine already matching splitType, or an uncompleted routine
  // occupying that weekday slot (if not already a completed session); otherwise insert fresh routine.
  let targetRoutine =
    currentWeekSessions.find((s) => !s.isCompleted && s.routineKey === params.splitType) ||
    currentWeekSessions.find((s) => !s.isCompleted && s.dayNumber === safeDayIdx + 1);

  let routineId: string;
  if (targetRoutine) {
    routineId = targetRoutine.id;
    await db
      .update(routines)
      .set({
        routineKey: params.splitType,
        splitName: desiredTitle,
        splitCategory: splitDef.splitCategory,
        isCompleted: false,
        completedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(routines.id, routineId));

    await db.delete(routineExercises).where(eq(routineExercises.routineId, routineId));
  } else {
    routineId = crypto.randomUUID();
    await db.insert(routines).values({
      id: routineId,
      programId: activeProg.id,
      userId: params.userId,
      weekNumber: activeProg.currentWeek,
      dayNumber: safeDayIdx + 1,
      routineKey: params.splitType,
      splitName: desiredTitle,
      splitCategory: splitDef.splitCategory,
      estimatedDurationMin: sessionDuration,
      isCompleted: false,
    });
  }

  const rxValues = chosenExercises.map((exDef, sortOrder) => {
    const prescribed = buildExercisePrescription({
      exercise: exDef,
      gym,
      goal: userGoal,
      experience: userExp,
      week: activeProg!.currentWeek,
      isDeload: activeProg!.isDeloadWeek,
    });
    return {
      routineId,
      exerciseId: exDef.id,
      userId: params.userId,
      sortOrder,
      targetSets: prescribed.targetSets,
      targetReps: prescribed.targetReps,
      targetWeightKg: prescribed.targetWeightKg,
      targetRpe: prescribed.targetRpe,
      cueNote: prescribed.cueNote,
      isCompleted: false,
    };
  });

  if (rxValues.length > 0) {
    await db.insert(routineExercises).values(rxValues);
  }

  const hydrated = await hydrateProgram(activeProg.id);
  return {
    weeklySchedule: nextSchedule,
    program: hydrated,
    routineId,
    routineName: desiredTitle,
    exercises: chosenExercises.map((ex, idx) => ({
      name: ex.name,
      targetSets: rxValues[idx]?.targetSets ?? ex.defaultSets,
      targetReps: rxValues[idx]?.targetReps ?? `${ex.defaultRepsMin} - ${ex.defaultRepsMax}`,
      targetWeightKg: rxValues[idx]?.targetWeightKg ?? 20,
    })),
  };
}

export async function getActiveProgramForUser(userId: string): Promise<ProgramHydrated | null> {
  const [active] = await db
    .select()
    .from(programs)
    .where(
      and(
        eq(programs.userId, userId),
        eq(programs.isActive, true),
        isNull(programs.deletedAt),
      ),
    )
    .orderBy(desc(programs.createdAt))
    .limit(1);

  if (!active) return null;
  return hydrateProgram(active.id);
}

export async function createCustomExerciseIfNeeded(params: {
  userId: string;
  exerciseId?: string;
  name: string;
  primaryMuscle?: string;
  movementPattern?: string;
}): Promise<ExerciseRow> {
  if (params.exerciseId) {
    const [existing] = await db
      .select()
      .from(exercises)
      .where(eq(exercises.id, params.exerciseId))
      .limit(1);
    if (existing) return existing;
  }

  const [byName] = await db
    .select()
    .from(exercises)
    .where(eq(exercises.name, params.name.trim()))
    .limit(1);
  if (byName) return byName;

  const [created] = await db
    .insert(exercises)
    .values({
      id: params.exerciseId || `custom_${crypto.randomUUID().slice(0, 8)}`,
      userId: params.userId,
      name: params.name.trim(),
      primaryMuscleGroup: params.primaryMuscle || 'chest',
      secondaryMuscleGroups: [],
      movementPattern: params.movementPattern || 'horizontal_push',
      requiredEquipment: 'dumbbell',
      contraindicatedInjuries: [],
      defaultRepsMin: 10,
      defaultRepsMax: 12,
      defaultSets: 3,
      defaultRpe: 8,
      isCompound: true,
      cueNote: 'Added to workout',
      instructionSteps: [],
    })
    .returning();

  return created;
}
