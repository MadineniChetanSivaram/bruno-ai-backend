import { GoogleGenAI } from '@google/genai';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { db } from '../../db/connection.js';
import { bmiLogs, dietPlans, users, type DietMealItem } from '../../db/schema.js';
import { COACH_MODEL } from '../coach/coach.service.js';

export type DietType = 'non_veg' | 'eggetarian' | 'veg' | 'vegan';

const generatedMealSchema = z.object({
  slot: z.string().trim().min(1).max(60),
  title: z.string().trim().min(1).max(120),
  timing: z.string().trim().min(1).max(60),
  foods: z.array(z.string().trim().min(1).max(160)).min(1).max(8),
  calories: z.coerce.number().int().min(50).max(2500),
  proteinG: z.coerce.number().int().min(0).max(200),
  carbsG: z.coerce.number().int().min(0).max(300),
  fatsG: z.coerce.number().int().min(0).max(150),
});

const generatedPlanSchema = z.object({
  meals: z.array(generatedMealSchema).min(2).max(6),
  coachingTip: z.string().trim().max(260).optional(),
});

export interface ComputedMacroTargets {
  weightKg: number;
  weightSource: 'bmi_log' | 'profile' | 'default_estimate';
  bmi: number | null;
  goal: string;
  calories: number;
  proteinG: number;
  carbsG: number;
  fatsG: number;
  waterLiters: number;
}

export function computeMacroTargets(params: {
  bmiWeightKg?: number | null;
  profileWeightKg?: number | null;
  bmi?: number | null;
  goal?: string | null;
  daysPerWeek?: number | null;
}): ComputedMacroTargets {
  const hasBmiWeight = typeof params.bmiWeightKg === 'number' && params.bmiWeightKg > 25;
  const hasProfWeight = typeof params.profileWeightKg === 'number' && params.profileWeightKg > 25;
  const weightKg = hasBmiWeight
    ? params.bmiWeightKg!
    : hasProfWeight
      ? params.profileWeightKg!
      : 70;
  const weightSource: ComputedMacroTargets['weightSource'] = hasBmiWeight
    ? 'bmi_log'
    : hasProfWeight
      ? 'profile'
      : 'default_estimate';

  const days = Math.max(2, Math.min(6, params.daysPerWeek ?? 4));
  const goal = params.goal || 'strength';
  const maintenance = Math.round(weightKg * (29 + days * 1.1));

  let calories = maintenance;
  let proteinPerKg = 1.9;
  let fatPerKg = 0.85;

  if (goal === 'muscle') {
    calories = maintenance + 300;
    proteinPerKg = 2.0;
    fatPerKg = 0.85;
  } else if (goal === 'strength') {
    calories = maintenance + 150;
    proteinPerKg = 1.9;
    fatPerKg = 0.9;
  } else if (goal === 'recomp') {
    calories = maintenance - 250;
    proteinPerKg = 2.1;
    fatPerKg = 0.8;
  } else {
    calories = maintenance;
    proteinPerKg = 1.7;
    fatPerKg = 0.85;
  }

  const proteinG = Math.round(weightKg * proteinPerKg);
  const fatsG = Math.round(weightKg * fatPerKg);
  const carbsG = Math.max(80, Math.round((calories - proteinG * 4 - fatsG * 9) / 4));
  const waterLiters = Number(Math.max(2.5, Math.min(4.5, weightKg * 0.04)).toFixed(1));

  return {
    weightKg: Number(weightKg.toFixed(1)),
    weightSource,
    bmi: params.bmi ? Number(params.bmi.toFixed(1)) : null,
    goal,
    calories,
    proteinG,
    carbsG,
    fatsG,
    waterLiters,
  };
}

function buildMealTemplateLibrary(dietType: DietType): Array<{
  slot: string;
  title: string;
  timing: string;
  foods: string[];
}> {
  if (dietType === 'veg') {
    return [
      {
        slot: 'Breakfast',
        title: 'High-Protein Paneer & Oats Bowl',
        timing: '8:00 AM',
        foods: ['60g rolled oats cooked in milk', '100g low-fat paneer bhurji', '1 tbsp chia seeds & berries'],
      },
      {
        slot: 'Lunch',
        title: 'Soya Chunks & Dal Quinoa Plate',
        timing: '1:00 PM',
        foods: ['50g soya chunks stir-fry', '150g cooked rice or quinoa', '1 bowl thick moong dal & cucumber salad'],
      },
      {
        slot: 'Pre/Post Workout',
        title: 'Whey Shake & Banana Fuel',
        timing: '5:30 PM',
        foods: ['1 scoop whey protein in water', '1 medium banana', '12g roasted almonds'],
      },
      {
        slot: 'Dinner',
        title: 'Grilled Paneer & Chickpea Bowl',
        timing: '8:30 PM',
        foods: ['120g grilled paneer', '100g boiled chickpeas with veggies', '150g Greek yogurt / curd'],
      },
      {
        slot: 'Evening Snack',
        title: 'Roasted Chana & Greek Yogurt',
        timing: '10:00 PM',
        foods: ['40g roasted chana', '150g Greek yogurt'],
      },
    ];
  }

  if (dietType === 'eggetarian') {
    return [
      {
        slot: 'Breakfast',
        title: 'Whole Egg Omelette & Toast',
        timing: '8:00 AM',
        foods: ['3 whole eggs + 2 egg whites scramble', '2 slices whole grain toast', '1 fruit serving'],
      },
      {
        slot: 'Lunch',
        title: 'Paneer Bhurji & Brown Rice',
        timing: '1:00 PM',
        foods: ['120g low-fat paneer', '160g cooked rice', 'Mixed greens & 1 bowl dal'],
      },
      {
        slot: 'Pre/Post Workout',
        title: 'Whey Shake & Oats Banana',
        timing: '5:30 PM',
        foods: ['1 scoop whey isolate', '1 banana', '15g peanut butter'],
      },
      {
        slot: 'Dinner',
        title: 'Egg Curry & Quinoa Bowl',
        timing: '8:30 PM',
        foods: ['4 boiled egg whites + 1 whole egg', '120g cooked quinoa or 2 rotis', 'Steamed broccoli & bell peppers'],
      },
      {
        slot: 'Evening Snack',
        title: 'Greek Yogurt & Chia Bowl',
        timing: '10:00 PM',
        foods: ['180g plain Greek yogurt', '1 tbsp chia seeds'],
      },
    ];
  }

  if (dietType === 'vegan') {
    return [
      {
        slot: 'Breakfast',
        title: 'Tofu Scramble & Hemp Oats',
        timing: '8:00 AM',
        foods: ['150g firm tofu scramble with spinach', '60g rolled oats in soy milk', '1 tbsp hemp seeds'],
      },
      {
        slot: 'Lunch',
        title: 'Tempeh & Lentil Power Bowl',
        timing: '1:00 PM',
        foods: ['120g grilled tempeh or seitan', '150g cooked quinoa', '1 cup black lentils & greens'],
      },
      {
        slot: 'Pre/Post Workout',
        title: 'Pea Protein & Banana Smoothie',
        timing: '5:30 PM',
        foods: ['1.5 scoops plant protein powder', '1 banana', '250ml unsweetened soy milk'],
      },
      {
        slot: 'Dinner',
        title: 'Edamame, Soya & Sweet Potato',
        timing: '8:30 PM',
        foods: ['120g shelled edamame or soya chunks', '180g roasted sweet potato', 'Steamed mixed vegetables'],
      },
      {
        slot: 'Evening Snack',
        title: 'Roasted Soy Nuts & Almonds',
        timing: '10:00 PM',
        foods: ['40g roasted soy nuts', '10 almonds'],
      },
    ];
  }

  return [
    {
      slot: 'Breakfast',
      title: 'Eggs, Oats & Whey Power Breakfast',
      timing: '8:00 AM',
      foods: ['3 whole eggs + 2 egg whites', '55g rolled oats with berries', '1 slice whole wheat toast'],
    },
    {
      slot: 'Lunch',
      title: 'Grilled Chicken Breast & Rice Bowl',
      timing: '1:00 PM',
      foods: ['170g grilled chicken breast', '180g cooked jasmine/brown rice', 'Steamed veggies & olive oil drizzle'],
    },
    {
      slot: 'Pre/Post Workout',
      title: 'Whey Shake & Banana Fuel',
      timing: '5:30 PM',
      foods: ['1 scoop whey protein in water', '1 large banana', '12g almonds'],
    },
    {
      slot: 'Dinner',
      title: 'Lean Fish or Chicken & Sweet Potato',
      timing: '8:30 PM',
      foods: ['160g grilled salmon or chicken', '180g roasted sweet potato', 'Crisp garden salad'],
    },
    {
      slot: 'Evening Snack',
      title: 'Greek Yogurt & Nuts',
      timing: '10:00 PM',
      foods: ['160g Greek yogurt', '12g walnuts'],
    },
  ];
}

export function buildFallbackMeals(
  dietType: DietType,
  mealsPerDay: number,
  targets: ComputedMacroTargets,
): { meals: DietMealItem[]; coachingTip: string } {
  const templates = buildMealTemplateLibrary(dietType).slice(0, mealsPerDay);
  const splits =
    mealsPerDay === 3
      ? [0.3, 0.38, 0.32]
      : mealsPerDay === 5
        ? [0.24, 0.28, 0.16, 0.22, 0.1]
        : [0.25, 0.32, 0.16, 0.27];

  const meals: DietMealItem[] = templates.map((tpl, idx) => {
    const share = splits[idx] ?? 1 / templates.length;
    return {
      slot: tpl.slot,
      title: tpl.title,
      timing: tpl.timing,
      foods: tpl.foods,
      calories: Math.round(targets.calories * share),
      proteinG: Math.round(targets.proteinG * share),
      carbsG: Math.round(targets.carbsG * share),
      fatsG: Math.round(targets.fatsG * share),
    };
  });

  const coachingTip =
    targets.weightSource === 'default_estimate'
      ? `Log your weight in Profile → BMI Calculator for exact calorie calibration (currently estimated at ${targets.weightKg}kg).`
      : `Hit ${targets.proteinG}g protein across ${mealsPerDay} meals and drink ${targets.waterLiters}L water daily for your ${targets.goal} block.`;

  return { meals, coachingTip };
}

async function generateMealsWithGemini(params: {
  userName: string;
  dietType: DietType;
  mealsPerDay: number;
  allergies: string;
  targets: ComputedMacroTargets;
}): Promise<{ meals: DietMealItem[]; coachingTip: string; aiPowered: boolean }> {
  if (!env.GEMINI_API_KEY) {
    return {
      ...buildFallbackMeals(params.dietType, params.mealsPerDay, params.targets),
      aiPowered: false,
    };
  }

  try {
    const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    const prompt = [
      `Create a practical ${params.mealsPerDay}-meal daily fitness nutrition plan for ${params.userName}.`,
      `Diet type: ${params.dietType} (strictly respect this!). Allergies/avoids: ${params.allergies || 'None'}.`,
      `Goal: ${params.targets.goal}. Weight: ${params.targets.weightKg}kg${params.targets.bmi ? `, BMI: ${params.targets.bmi}` : ''}.`,
      `Daily macro targets: ${params.targets.calories} kcal, ${params.targets.proteinG}g protein, ${params.targets.carbsG}g carbs, ${params.targets.fatsG}g fats.`,
      `Return ONLY valid raw JSON (no markdown code fences) matching:`,
      `{"meals":[{"slot":"Breakfast","title":"...","timing":"8:00 AM","foods":["item with portion", "..."],"calories":600,"proteinG":40,"carbsG":65,"fatsG":18}],"coachingTip":"1 concise practical sentence under 25 words"}`,
    ].join('\n');

    let timer: ReturnType<typeof setTimeout> | undefined;
    const interaction = await Promise.race([
      ai.interactions.create({
        model: COACH_MODEL,
        store: false,
        generation_config: { thinking_level: 'minimal', max_output_tokens: 700 },
        input: prompt,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Diet Gemini timeout')), 15_000);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });

    const raw = (interaction.output_text || '').trim();
    const cleaned = raw
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    const parsedJson = JSON.parse(cleaned);
    const validated = generatedPlanSchema.safeParse(parsedJson);
    if (validated.success) {
      return {
        meals: validated.data.meals.slice(0, params.mealsPerDay),
        coachingTip:
          validated.data.coachingTip ||
          `Target ${params.targets.proteinG}g protein and ${params.targets.waterLiters}L water today.`,
        aiPowered: true,
      };
    }
  } catch (err) {
    console.warn('[NutritionService] Gemini meal generation fallback:', err);
  }

  return {
    ...buildFallbackMeals(params.dietType, params.mealsPerDay, params.targets),
    aiPowered: false,
  };
}

export async function getOrCreateDietPlanForUser(
  userId: string,
  options?: {
    forceRegenerate?: boolean;
    dietType?: DietType;
    mealsPerDay?: number;
    allergies?: string;
  },
) {
  const [[userRow], [latestBmi], [existing]] = await Promise.all([
    db.select().from(users).where(eq(users.id, userId)).limit(1),
    db
      .select()
      .from(bmiLogs)
      .where(eq(bmiLogs.userId, userId))
      .orderBy(desc(bmiLogs.loggedAt))
      .limit(1),
    db.select().from(dietPlans).where(eq(dietPlans.userId, userId)).limit(1),
  ]);

  const dietType: DietType =
    options?.dietType ?? (existing?.dietType as DietType) ?? 'non_veg';
  const mealsPerDay = options?.mealsPerDay ?? existing?.mealsPerDay ?? 4;
  const allergies =
    options?.allergies !== undefined ? options.allergies : (existing?.allergies ?? '');

  const targets = computeMacroTargets({
    bmiWeightKg: latestBmi?.weightKg,
    profileWeightKg: userRow?.weightKg,
    bmi: latestBmi?.bmi,
    goal: userRow?.goal,
    daysPerWeek: userRow?.daysPerWeek,
  });

  const needsGeneration =
    Boolean(options?.forceRegenerate) ||
    !existing ||
    existing.dietType !== dietType ||
    existing.mealsPerDay !== mealsPerDay ||
    existing.allergies !== allergies ||
    Math.abs(existing.dailyCalories - targets.calories) > 75 ||
    !Array.isArray(existing.mealsJson) ||
    existing.mealsJson.length === 0;

  if (!needsGeneration && existing) {
    return {
      dietType: existing.dietType as DietType,
      mealsPerDay: existing.mealsPerDay,
      allergies: existing.allergies,
      calories: existing.dailyCalories,
      proteinG: existing.proteinTargetG,
      carbsG: existing.carbsTargetG,
      fatsG: existing.fatsTargetG,
      waterLiters: existing.waterLiters,
      weightKg: targets.weightKg,
      weightSource: targets.weightSource,
      bmi: targets.bmi,
      goal: targets.goal,
      meals: existing.mealsJson,
      coachingTip: existing.coachingTip,
      aiPowered: existing.aiPowered,
      updatedAt: existing.updatedAt,
    };
  }

  const generated = await generateMealsWithGemini({
    userName: userRow?.name || 'Athlete',
    dietType,
    mealsPerDay,
    allergies,
    targets,
  });

  const now = new Date();
  const [saved] = await db
    .insert(dietPlans)
    .values({
      userId,
      dietType,
      mealsPerDay,
      allergies,
      dailyCalories: targets.calories,
      proteinTargetG: targets.proteinG,
      carbsTargetG: targets.carbsG,
      fatsTargetG: targets.fatsG,
      waterLiters: targets.waterLiters,
      mealsJson: generated.meals,
      coachingTip: generated.coachingTip,
      aiPowered: generated.aiPowered,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: dietPlans.userId,
      set: {
        dietType,
        mealsPerDay,
        allergies,
        dailyCalories: targets.calories,
        proteinTargetG: targets.proteinG,
        carbsTargetG: targets.carbsG,
        fatsTargetG: targets.fatsG,
        waterLiters: targets.waterLiters,
        mealsJson: generated.meals,
        coachingTip: generated.coachingTip,
        aiPowered: generated.aiPowered,
        updatedAt: now,
      },
    })
    .returning();

  return {
    dietType: saved.dietType as DietType,
    mealsPerDay: saved.mealsPerDay,
    allergies: saved.allergies,
    calories: saved.dailyCalories,
    proteinG: saved.proteinTargetG,
    carbsG: saved.carbsTargetG,
    fatsG: saved.fatsTargetG,
    waterLiters: saved.waterLiters,
    weightKg: targets.weightKg,
    weightSource: targets.weightSource,
    bmi: targets.bmi,
    goal: targets.goal,
    meals: saved.mealsJson,
    coachingTip: saved.coachingTip,
    aiPowered: saved.aiPowered,
    updatedAt: saved.updatedAt,
  };
}
