import { GoogleGenAI } from '@google/genai';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { db } from '../../db/connection.js';
import {
  bmiLogs,
  DEFAULT_WEEKLY_SCHEDULE,
  dietPlans,
  users,
  type DietDayPlan,
  type DietMealItem,
} from '../../db/schema.js';
import { COACH_MODEL } from '../coach/coach.service.js';

export type DietType = 'non_veg' | 'eggetarian' | 'veg' | 'vegan';

export const DAY_NAMES = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

export function getTodayDayIndex(): number {
  return (new Date().getDay() + 6) % 7;
}

export function normalizeDayIndex(value?: unknown): number {
  const num = Number(value);
  if (Number.isInteger(num) && num >= 0 && num <= 6) {
    return num;
  }
  return getTodayDayIndex();
}

export function formatWorkoutFocus(tag?: string | null): string {
  const clean = (tag || 'rest').trim().toLowerCase();
  if (!clean || clean === 'rest') return 'Rest Day';
  return `${clean.charAt(0).toUpperCase()}${clean.slice(1)} Day`;
}

export const mealItemSchema = z.object({
  slot: z.string().trim().min(1).max(60),
  title: z.string().trim().min(1).max(120),
  timing: z.string().trim().min(1).max(60),
  foods: z.array(z.string().trim().min(1).max(160)).min(1).max(8),
  calories: z.coerce.number().int().min(20).max(3000),
  proteinG: z.coerce.number().int().min(0).max(250),
  carbsG: z.coerce.number().int().min(0).max(400),
  fatsG: z.coerce.number().int().min(0).max(200),
});

const generatedPlanSchema = z.object({
  meals: z.array(mealItemSchema).min(2).max(6),
  coachingTip: z.string().trim().max(260).optional(),
});

export interface ComputedMacroTargets {
  weightKg: number;
  weightSource: 'bmi_log' | 'profile' | 'default_estimate';
  bmi: number | null;
  goal: string;
  workoutFocus: string;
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
  workoutTag?: string | null;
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
  const isRestDay = (params.workoutTag || '').trim().toLowerCase() === 'rest';
  const workoutFocus = params.workoutTag ? formatWorkoutFocus(params.workoutTag) : 'Training Day';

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

  // Lighter carbohydrate load on recovery/rest days while keeping protein steady
  if (isRestDay) {
    calories = Math.max(1300, calories - 120);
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
    workoutFocus,
    calories,
    proteinG,
    carbsG,
    fatsG,
    waterLiters,
  };
}

type MealTpl = { slot: string; title: string; timing: string; foods: string[] };

const MEAL_ROTATIONS: Record<DietType, MealTpl[][]> = {
  veg: [
    [
      { slot: 'Breakfast', title: 'High-Protein Paneer & Oats Bowl', timing: '8:00 AM', foods: ['60g rolled oats cooked in milk', '100g low-fat paneer bhurji', '1 tbsp chia seeds & berries'] },
      { slot: 'Lunch', title: 'Soya Chunks & Dal Quinoa Plate', timing: '1:00 PM', foods: ['50g soya chunks stir-fry', '150g cooked quinoa or rice', '1 bowl thick moong dal & cucumber salad'] },
      { slot: 'Pre/Post Workout', title: 'Whey Shake & Banana Fuel', timing: '5:30 PM', foods: ['1 scoop whey protein in water', '1 medium banana', '12g roasted almonds'] },
      { slot: 'Dinner', title: 'Grilled Paneer & Chickpea Bowl', timing: '8:30 PM', foods: ['120g grilled paneer', '100g boiled chickpeas with veggies', '150g Greek yogurt / curd'] },
      { slot: 'Evening Snack', title: 'Roasted Chana & Yogurt', timing: '10:00 PM', foods: ['40g roasted chana', '150g Greek yogurt'] },
    ],
    [
      { slot: 'Breakfast', title: 'Moong Dal Chilla & Mint Curd', timing: '8:00 AM', foods: ['2 protein-packed moong dal chillas stuffed with paneer', '150g Greek yogurt / curd', '1 apple'] },
      { slot: 'Lunch', title: 'Rajma Brown Rice & Salad', timing: '1:00 PM', foods: ['180g kidney bean curry (rajma)', '150g cooked brown rice', 'Kachumber salad & roasted seeds'] },
      { slot: 'Pre/Post Workout', title: 'Cold Coffee Whey & Dates', timing: '5:30 PM', foods: ['1 scoop whey isolate blended with iced milk', '2 Medjool dates', '10g pumpkin seeds'] },
      { slot: 'Dinner', title: 'Tofu Palak & 2 Multigrain Rotis', timing: '8:30 PM', foods: ['150g tofu spinach curry', '2 multigrain rotis', 'Steamed broccoli & carrots'] },
      { slot: 'Evening Snack', title: 'Cottage Cheese & Berries', timing: '10:00 PM', foods: ['100g low-fat paneer cubes', 'Handful of blueberries'] },
    ],
    [
      { slot: 'Breakfast', title: 'Greek Yogurt Granola & Nuts', timing: '8:00 AM', foods: ['220g strained Greek yogurt', '45g high-protein muesli', '15g chopped walnuts & honey drizzle'] },
      { slot: 'Lunch', title: 'Chickpea & Paneer Millet Khichdi', timing: '1:00 PM', foods: ['180g millet & dal khichdi', '100g grilled paneer tikka', 'Cucumber raita'] },
      { slot: 'Pre/Post Workout', title: 'Whey Shake & Toast', timing: '5:30 PM', foods: ['1 scoop whey protein', '2 slices whole wheat toast', '1 tsp seed butter'] },
      { slot: 'Dinner', title: 'Soya Keema & Sweet Potato', timing: '8:30 PM', foods: ['60g soya granules masala', '180g roasted sweet potato', 'Sauteed green beans'] },
      { slot: 'Evening Snack', title: 'Spiced Makhana & Milk', timing: '10:00 PM', foods: ['30g roasted fox nuts (makhana)', '200ml warm milk'] },
    ],
    [
      { slot: 'Breakfast', title: 'Besan Paneer Toast & Smoothie', timing: '8:00 AM', foods: ['2 slices besan-crusted protein toast', '80g paneer bhurji', 'Spinach & banana milk smoothie'] },
      { slot: 'Lunch', title: 'Chole Quinoa Power Bowl', timing: '1:00 PM', foods: ['160g spiced chickpeas', '140g cooked quinoa', '1 bowl thick lentil soup & greens'] },
      { slot: 'Pre/Post Workout', title: 'Fruit & Whey Recovery Bowl', timing: '5:30 PM', foods: ['1 scoop whey mixed in curd', '1 sliced banana', '12g cashews'] },
      { slot: 'Dinner', title: 'Stir-Fried Paneer & Veggie Noodles', timing: '8:30 PM', foods: ['130g seared paneer cubes', 'Whole wheat noodles & bell peppers', 'Soy-garlic drizzle'] },
      { slot: 'Evening Snack', title: 'Warm Turmeric Milk & Almonds', timing: '10:00 PM', foods: ['250ml toned milk', '10 soaked almonds'] },
    ],
  ],
  eggetarian: [
    [
      { slot: 'Breakfast', title: 'Whole Egg Omelette & Toast', timing: '8:00 AM', foods: ['3 whole eggs + 2 egg whites scramble', '2 slices whole grain toast', '1 fruit serving'] },
      { slot: 'Lunch', title: 'Paneer Bhurji & Brown Rice', timing: '1:00 PM', foods: ['120g low-fat paneer', '160g cooked rice', 'Mixed greens & 1 bowl dal'] },
      { slot: 'Pre/Post Workout', title: 'Whey Shake & Oats Banana', timing: '5:30 PM', foods: ['1 scoop whey isolate', '1 banana', '15g almond butter'] },
      { slot: 'Dinner', title: 'Egg Curry & Quinoa Bowl', timing: '8:30 PM', foods: ['4 boiled egg whites + 1 whole egg', '120g cooked quinoa or 2 rotis', 'Steamed broccoli & bell peppers'] },
      { slot: 'Evening Snack', title: 'Greek Yogurt & Chia Bowl', timing: '10:00 PM', foods: ['180g plain Greek yogurt', '1 tbsp chia seeds'] },
    ],
    [
      { slot: 'Breakfast', title: 'Protein French Toast & Boiled Eggs', timing: '8:00 AM', foods: ['2 slices egg-dipped whole wheat French toast', '2 boiled egg whites', 'Mixed berries'] },
      { slot: 'Lunch', title: 'Egg Fried Rice & Soya Stir-Fry', timing: '1:00 PM', foods: ['3 egg whites + 1 whole egg fried rice', '40g crispy soya chunks', 'Crisp cucumber & carrot sticks'] },
      { slot: 'Pre/Post Workout', title: 'Whey Banana Smoothie', timing: '5:30 PM', foods: ['1 scoop whey protein', '1 banana', '200ml milk'] },
      { slot: 'Dinner', title: 'Shakshuka Eggs & Multigrain Roti', timing: '8:30 PM', foods: ['3 poached eggs in spiced tomato sauce', '2 multigrain rotis', '100g roasted zucchini'] },
      { slot: 'Evening Snack', title: 'Boiled Egg Whites & Chana', timing: '10:00 PM', foods: ['3 boiled egg whites', '30g roasted chana'] },
    ],
    [
      { slot: 'Breakfast', title: 'Oats, Egg Bhurji & Fruit', timing: '8:00 AM', foods: ['4 egg whites + 1 whole egg bhurji', '50g savory oats', '1 orange'] },
      { slot: 'Lunch', title: 'Dal Tadka, Paneer & Jeera Rice', timing: '1:00 PM', foods: ['100g grilled paneer', '150g jeera rice', '1 bowl yellow dal'] },
      { slot: 'Pre/Post Workout', title: 'Curd Rice or Whey & Apple', timing: '5:30 PM', foods: ['1 scoop whey protein in water', '1 large apple', '12g walnuts'] },
      { slot: 'Dinner', title: 'Masala Omelette & Sweet Potato', timing: '8:30 PM', foods: ['4-egg herb omelette (2 whole, 2 whites)', '180g roasted sweet potato', 'Steamed greens'] },
      { slot: 'Evening Snack', title: 'Greek Yogurt & Seeds', timing: '10:00 PM', foods: ['160g Greek yogurt', '1 tbsp pumpkin seeds'] },
    ],
    [
      { slot: 'Breakfast', title: 'Avocado Egg Muffins & Oats', timing: '8:00 AM', foods: ['3 baked egg & spinach muffins', '50g rolled oats in milk', 'Strawberries'] },
      { slot: 'Lunch', title: 'Egg & Chickpea Grain Bowl', timing: '1:00 PM', foods: ['2 boiled eggs + 100g spiced chickpeas', '140g cooked quinoa', 'Mint yogurt dressing'] },
      { slot: 'Pre/Post Workout', title: 'Whey Shake & Dates', timing: '5:30 PM', foods: ['1 scoop whey isolate', '2 dates', '10 almonds'] },
      { slot: 'Dinner', title: 'Paneer Tikka & Boiled Egg Salad', timing: '8:30 PM', foods: ['110g grilled paneer tikka', '2 boiled eggs', 'Sweet corn & mixed greens'] },
      { slot: 'Evening Snack', title: 'Casein/Yogurt Cup', timing: '10:00 PM', foods: ['180g curd', '1 tbsp flaxseed powder'] },
    ],
  ],
  vegan: [
    [
      { slot: 'Breakfast', title: 'Tofu Scramble & Hemp Oats', timing: '8:00 AM', foods: ['150g firm tofu scramble with spinach', '60g rolled oats in soy milk', '1 tbsp hemp seeds'] },
      { slot: 'Lunch', title: 'Tempeh & Lentil Power Bowl', timing: '1:00 PM', foods: ['120g grilled tempeh or seitan', '150g cooked quinoa', '1 cup black lentils & greens'] },
      { slot: 'Pre/Post Workout', title: 'Pea Protein & Banana Smoothie', timing: '5:30 PM', foods: ['1.5 scoops plant protein powder', '1 banana', '250ml unsweetened soy milk'] },
      { slot: 'Dinner', title: 'Edamame, Soya & Sweet Potato', timing: '8:30 PM', foods: ['120g shelled edamame or soya chunks', '180g roasted sweet potato', 'Steamed mixed vegetables'] },
      { slot: 'Evening Snack', title: 'Roasted Soy Nuts & Almonds', timing: '10:00 PM', foods: ['40g roasted soy nuts', '10 almonds'] },
    ],
    [
      { slot: 'Breakfast', title: 'Chia Soy Pudding & Vegan Toast', timing: '8:00 AM', foods: ['250ml high-protein soy milk chia pudding', '2 slices sprouted toast with hummus', '1 sliced kiwi'] },
      { slot: 'Lunch', title: 'Soya Keema & Brown Rice', timing: '1:00 PM', foods: ['60g dry soya granules cooked with peas', '160g brown rice', 'Lemon cucumber salad'] },
      { slot: 'Pre/Post Workout', title: 'Plant Protein & Oats Shake', timing: '5:30 PM', foods: ['1.5 scoops soy/pea protein', '30g blended oats', '1 banana'] },
      { slot: 'Dinner', title: 'Black Bean & Tofu Burrito Bowl', timing: '8:30 PM', foods: ['140g seared tofu', '130g black beans', '120g cilantro lime rice & salsa'] },
      { slot: 'Evening Snack', title: 'Edamame & Pumpkin Seeds', timing: '10:00 PM', foods: ['80g steamed edamame', '15g pumpkin seeds'] },
    ],
    [
      { slot: 'Breakfast', title: 'Moong Besan Chilla & Soy Yogurt', timing: '8:00 AM', foods: ['2 savory lentil crepes (chilla)', '150g soy yogurt', '1 apple'] },
      { slot: 'Lunch', title: 'Seitan Stir-Fry & Jasmine Rice', timing: '1:00 PM', foods: ['130g grilled seitan strips', '160g cooked rice', 'Broccoli & sesame stir-fry'] },
      { slot: 'Pre/Post Workout', title: 'Vegan Berry Recovery Shake', timing: '5:30 PM', foods: ['1.5 scoops vegan protein', '100g frozen berries', '250ml soy milk'] },
      { slot: 'Dinner', title: 'Red Lentil Dal & Quinoa Plate', timing: '8:30 PM', foods: ['1.5 cups thick masoor dal', '140g quinoa', 'Roasted cauliflower & olive oil'] },
      { slot: 'Evening Snack', title: 'Roasted Chickpeas & Walnuts', timing: '10:00 PM', foods: ['45g crispy chickpeas', '10g walnuts'] },
    ],
    [
      { slot: 'Breakfast', title: 'High-Protein Overnight Soy Oats', timing: '8:00 AM', foods: ['60g rolled oats + 1 scoop plant protein', '250ml soy milk', '1 tbsp chia seeds & banana'] },
      { slot: 'Lunch', title: 'Mediterranean Chickpea & Tofu Plate', timing: '1:00 PM', foods: ['140g herb baked tofu', '130g chickpeas & tahini', 'Whole wheat pita & greens'] },
      { slot: 'Pre/Post Workout', title: 'Banana & Plant Protein Shake', timing: '5:30 PM', foods: ['1.5 scoops pea-rice protein blend', '1 banana', '12g almonds'] },
      { slot: 'Dinner', title: 'Tempeh Teriyaki & Noodles', timing: '8:30 PM', foods: ['130g glazed tempeh', '150g soba/whole wheat noodles', 'Edamame & bok choy'] },
      { slot: 'Evening Snack', title: 'Soy Milk & Hemp Seed Cup', timing: '10:00 PM', foods: ['250ml unsweetened soy milk', '15g hemp hearts'] },
    ],
  ],
  non_veg: [
    [
      { slot: 'Breakfast', title: 'Eggs, Oats & Whey Power Breakfast', timing: '8:00 AM', foods: ['3 whole eggs + 2 egg whites', '55g rolled oats with berries', '1 slice whole wheat toast'] },
      { slot: 'Lunch', title: 'Grilled Chicken Breast & Rice Bowl', timing: '1:00 PM', foods: ['170g grilled chicken breast', '180g cooked jasmine/brown rice', 'Steamed veggies & olive oil drizzle'] },
      { slot: 'Pre/Post Workout', title: 'Whey Shake & Banana Fuel', timing: '5:30 PM', foods: ['1 scoop whey protein in water', '1 large banana', '12g almonds'] },
      { slot: 'Dinner', title: 'Lean Fish or Chicken & Sweet Potato', timing: '8:30 PM', foods: ['160g grilled salmon or chicken', '180g roasted sweet potato', 'Crisp garden salad'] },
      { slot: 'Evening Snack', title: 'Greek Yogurt & Nuts', timing: '10:00 PM', foods: ['160g Greek yogurt', '12g walnuts'] },
    ],
    [
      { slot: 'Breakfast', title: 'Chicken Sausage & Egg Scramble', timing: '8:00 AM', foods: ['3 egg whites + 2 whole eggs', '70g lean chicken sausage', '2 slices sourdough toast'] },
      { slot: 'Lunch', title: 'Spiced Chicken Tikka & Quinoa Bowl', timing: '1:00 PM', foods: ['175g tandoori chicken breast', '150g cooked quinoa', 'Mint yogurt & cucumber salad'] },
      { slot: 'Pre/Post Workout', title: 'Iced Whey & Apple Crunch', timing: '5:30 PM', foods: ['1 scoop whey isolate', '1 large crisp apple', '12g roasted almonds'] },
      { slot: 'Dinner', title: 'Garlic Herb Tilapia & Mashed Potato', timing: '8:30 PM', foods: ['180g pan-seared fish fillet', '190g herb mashed potato', 'Steamed asparagus & greens'] },
      { slot: 'Evening Snack', title: 'Paneer/Cottage Cheese & Berries', timing: '10:00 PM', foods: ['120g low-fat cottage cheese', 'Handful of berries'] },
    ],
    [
      { slot: 'Breakfast', title: 'Overnight Protein Oats & Boiled Eggs', timing: '8:00 AM', foods: ['55g oats + half scoop whey', '2 boiled whole eggs', '1 tbsp chia seeds & banana'] },
      { slot: 'Lunch', title: 'Lean Turkey or Chicken Wrap', timing: '1:00 PM', foods: ['170g shredded chicken/turkey in whole wheat wrap', '100g black bean side salad', 'Light yogurt sauce'] },
      { slot: 'Pre/Post Workout', title: 'Whey Shake & Dates Energy', timing: '5:30 PM', foods: ['1 scoop whey protein', '3 dates', '10g pumpkin seeds'] },
      { slot: 'Dinner', title: 'Grilled Prawns or Chicken & Fried Rice', timing: '8:30 PM', foods: ['170g grilled prawns or chicken thigh', '170g egg fried rice', 'Stir-fried bell peppers'] },
      { slot: 'Evening Snack', title: 'Greek Yogurt & Honey Almonds', timing: '10:00 PM', foods: ['170g Greek yogurt', '10 almonds'] },
    ],
    [
      { slot: 'Breakfast', title: 'Smoked Chicken & Veggie Omelette', timing: '8:00 AM', foods: ['4-egg spinach omelette', '2 slices whole grain toast', '1 orange'] },
      { slot: 'Lunch', title: 'Lemon Herb Chicken & Dal Rice', timing: '1:00 PM', foods: ['165g lemon herb chicken', '150g basmati/brown rice', '1 small bowl yellow dal'] },
      { slot: 'Pre/Post Workout', title: 'Whey Banana Oat Smoothie', timing: '5:30 PM', foods: ['1 scoop whey protein', '1 banana', '25g quick oats'] },
      { slot: 'Dinner', title: 'Teriyaki Salmon or Chicken & Veggies', timing: '8:30 PM', foods: ['160g glazed salmon or chicken', '160g steamed rice or noodles', 'Edamame & broccoli'] },
      { slot: 'Evening Snack', title: 'Egg Whites & Warm Milk', timing: '10:00 PM', foods: ['3 boiled egg whites', '200ml warm toned milk'] },
    ],
  ],
};

function sanitizeFoodsForAllergies(foods: string[], allergies: string): string[] {
  const allergyTerms = allergies
    .toLowerCase()
    .split(/[,;/]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 3);

  if (allergyTerms.length === 0) return foods;
  return foods.map((item) => {
    const lower = item.toLowerCase();
    for (const term of allergyTerms) {
      if (lower.includes(term)) {
        if (term.includes('peanut')) return item.replace(/peanut butter|peanuts?/gi, 'sunflower seed butter');
        if (term.includes('dairy') || term.includes('lactose') || term.includes('milk')) {
          return item
            .replace(/greek yogurt|curd/gi, 'unsweetened soy yogurt')
            .replace(/paneer/gi, 'extra-firm tofu')
            .replace(/whey/gi, 'plant protein')
            .replace(/milk/gi, 'soy/almond milk');
        }
        return `${item} (swap out ${term})`;
      }
    }
    return item;
  });
}

export function buildFallbackMeals(
  dietType: DietType,
  mealsPerDay: number,
  targets: ComputedMacroTargets,
  dayIndex = 0,
  allergies = '',
): { meals: DietMealItem[]; coachingTip: string } {
  const rotations = MEAL_ROTATIONS[dietType] || MEAL_ROTATIONS.non_veg;
  const chosenSet = rotations[((dayIndex % rotations.length) + rotations.length) % rotations.length];
  const templates = chosenSet.slice(0, mealsPerDay);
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
      foods: sanitizeFoodsForAllergies(tpl.foods, allergies),
      calories: Math.round(targets.calories * share),
      proteinG: Math.round(targets.proteinG * share),
      carbsG: Math.round(targets.carbsG * share),
      fatsG: Math.round(targets.fatsG * share),
    };
  });

  const dayName = DAY_NAMES[dayIndex] || 'Today';
  const coachingTip =
    targets.weightSource === 'default_estimate'
      ? `${dayName} (${targets.workoutFocus}): Log your weight in Profile → BMI Calculator for exact calorie calibration (estimated ${targets.weightKg}kg).`
      : `${dayName} (${targets.workoutFocus}): Hit ${targets.proteinG}g protein across ${mealsPerDay} meals and ${targets.waterLiters}L water.`;

  return { meals, coachingTip };
}

async function generateMealsWithGemini(params: {
  userName: string;
  dayName: string;
  workoutFocus: string;
  dietType: DietType;
  mealsPerDay: number;
  allergies: string;
  targets: ComputedMacroTargets;
  dayIndex: number;
}): Promise<{ meals: DietMealItem[]; coachingTip: string; aiPowered: boolean }> {
  if (!env.GEMINI_API_KEY) {
    return {
      ...buildFallbackMeals(
        params.dietType,
        params.mealsPerDay,
        params.targets,
        params.dayIndex,
        params.allergies,
      ),
      aiPowered: false,
    };
  }

  try {
    const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    const prompt = [
      `Create a practical ${params.mealsPerDay}-meal nutrition plan for ${params.dayName} (${params.workoutFocus}) for ${params.userName}.`,
      `Diet type: ${params.dietType} (strictly respect this!). Allergies/avoids: ${params.allergies || 'None'}.`,
      `Goal: ${params.targets.goal}. Weight: ${params.targets.weightKg}kg${params.targets.bmi ? `, BMI: ${params.targets.bmi}` : ''}.`,
      `Daily macro targets: ${params.targets.calories} kcal, ${params.targets.proteinG}g protein, ${params.targets.carbsG}g carbs, ${params.targets.fatsG}g fats.`,
      `Keep meals distinct and appetizing for ${params.dayName}.`,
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
          `${params.dayName}: Target ${params.targets.proteinG}g protein and ${params.targets.waterLiters}L water.`,
        aiPowered: true,
      };
    }
  } catch (err) {
    console.warn('[NutritionService] Gemini meal generation fallback:', err);
  }

  return {
    ...buildFallbackMeals(
      params.dietType,
      params.mealsPerDay,
      params.targets,
      params.dayIndex,
      params.allergies,
    ),
    aiPowered: false,
  };
}

function buildSuggestedDayPlan(params: {
  dayIndex: number;
  dietType: DietType;
  mealsPerDay: number;
  allergies: string;
  targets: ComputedMacroTargets;
  nowIso: string;
}): DietDayPlan {
  const { meals, coachingTip } = buildFallbackMeals(
    params.dietType,
    params.mealsPerDay,
    params.targets,
    params.dayIndex,
    params.allergies,
  );
  return {
    dayIndex: params.dayIndex,
    dayName: DAY_NAMES[params.dayIndex] || 'Monday',
    dietType: params.dietType,
    mealsPerDay: params.mealsPerDay,
    allergies: params.allergies,
    calories: params.targets.calories,
    proteinG: params.targets.proteinG,
    carbsG: params.targets.carbsG,
    fatsG: params.targets.fatsG,
    waterLiters: params.targets.waterLiters,
    workoutFocus: params.targets.workoutFocus,
    meals,
    coachingTip,
    aiPowered: false,
    isCustomized: false,
    updatedAt: params.nowIso,
  };
}

function formatPlanResponse(params: {
  selectedDayIndex: number;
  weeklyDays: Record<string, DietDayPlan>;
  weightKg: number;
  weightSource: ComputedMacroTargets['weightSource'];
  bmi: number | null;
  goal: string;
}) {
  const active =
    params.weeklyDays[String(params.selectedDayIndex)] ||
    params.weeklyDays[String(getTodayDayIndex())] ||
    Object.values(params.weeklyDays)[0];

  return {
    dayIndex: active.dayIndex,
    dayName: active.dayName,
    selectedDayIndex: params.selectedDayIndex,
    dietType: active.dietType,
    mealsPerDay: active.mealsPerDay,
    allergies: active.allergies,
    calories: active.calories,
    proteinG: active.proteinG,
    carbsG: active.carbsG,
    fatsG: active.fatsG,
    waterLiters: active.waterLiters,
    workoutFocus: active.workoutFocus || 'Training Day',
    weightKg: params.weightKg,
    weightSource: params.weightSource,
    bmi: params.bmi,
    goal: params.goal,
    meals: active.meals,
    coachingTip: active.coachingTip,
    aiPowered: active.aiPowered,
    isCustomized: Boolean(active.isCustomized),
    updatedAt: active.updatedAt,
    weeklyDays: params.weeklyDays,
  };
}

export async function getOrCreateDietPlanForUser(
  userId: string,
  options?: {
    dayIndex?: number;
    forceRegenerate?: boolean;
    dietType?: DietType;
    mealsPerDay?: number;
    allergies?: string;
    applyToAllDays?: boolean;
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

  const selectedDayIndex = normalizeDayIndex(options?.dayIndex);
  const weeklySchedule = (userRow?.weeklySchedule || DEFAULT_WEEKLY_SCHEDULE) as Record<
    number,
    string
  >;
  const now = new Date();
  const nowIso = now.toISOString();

  const existingWeekly: Record<string, DietDayPlan> = {
    ...(existing?.weeklyPlansJson || {}),
  };

  const baseDietType: DietType =
    options?.dietType ??
    (existingWeekly[String(selectedDayIndex)]?.dietType as DietType) ??
    (existing?.dietType as DietType) ??
    'non_veg';
  const baseMealsPerDay =
    options?.mealsPerDay ??
    existingWeekly[String(selectedDayIndex)]?.mealsPerDay ??
    existing?.mealsPerDay ??
    4;
  const baseAllergies =
    options?.allergies !== undefined
      ? options.allergies
      : (existingWeekly[String(selectedDayIndex)]?.allergies ?? existing?.allergies ?? '');

  // Ensure all 7 days exist cleanly
  let changed = !existing;
  const dayTargetsMap: Record<number, ComputedMacroTargets> = {};

  for (let d = 0; d < 7; d++) {
    const workoutTag = weeklySchedule[d] ?? DEFAULT_WEEKLY_SCHEDULE[d] ?? 'rest';
    const targets = computeMacroTargets({
      bmiWeightKg: latestBmi?.weightKg,
      profileWeightKg: userRow?.weightKg,
      bmi: latestBmi?.bmi,
      goal: userRow?.goal,
      daysPerWeek: userRow?.daysPerWeek,
      workoutTag,
    });
    dayTargetsMap[d] = targets;

    const key = String(d);
    const curDay = existingWeekly[key];

    if (!curDay || !Array.isArray(curDay.meals) || curDay.meals.length === 0) {
      // Seed from legacy single-day columns on today if present
      if (
        d === getTodayDayIndex() &&
        existing &&
        Array.isArray(existing.mealsJson) &&
        existing.mealsJson.length > 0 &&
        !options?.forceRegenerate
      ) {
        existingWeekly[key] = {
          dayIndex: d,
          dayName: DAY_NAMES[d],
          dietType: (existing.dietType as DietType) || baseDietType,
          mealsPerDay: existing.mealsPerDay || baseMealsPerDay,
          allergies: existing.allergies || '',
          calories: existing.dailyCalories,
          proteinG: existing.proteinTargetG,
          carbsG: existing.carbsTargetG,
          fatsG: existing.fatsTargetG,
          waterLiters: existing.waterLiters,
          workoutFocus: targets.workoutFocus,
          meals: existing.mealsJson,
          coachingTip: existing.coachingTip,
          aiPowered: existing.aiPowered,
          isCustomized: false,
          updatedAt: existing.updatedAt.toISOString(),
        };
      } else {
        existingWeekly[key] = buildSuggestedDayPlan({
          dayIndex: d,
          dietType: baseDietType,
          mealsPerDay: baseMealsPerDay,
          allergies: baseAllergies,
          targets,
          nowIso,
        });
      }
      changed = true;
    } else {
      // Keep workoutFocus aligned if user updated weekly gym schedule
      if (curDay.workoutFocus !== targets.workoutFocus) {
        curDay.workoutFocus = targets.workoutFocus;
        changed = true;
      }
      // Recalibrate non-customized day targets if weight/BMI changed significantly
      if (!curDay.isCustomized && Math.abs(curDay.calories - targets.calories) > 75) {
        existingWeekly[key] = buildSuggestedDayPlan({
          dayIndex: d,
          dietType: curDay.dietType,
          mealsPerDay: curDay.mealsPerDay,
          allergies: curDay.allergies,
          targets,
          nowIso,
        });
        changed = true;
      }
    }

    if (options?.applyToAllDays && d !== selectedDayIndex) {
      existingWeekly[key] = buildSuggestedDayPlan({
        dayIndex: d,
        dietType: baseDietType,
        mealsPerDay: baseMealsPerDay,
        allergies: baseAllergies,
        targets,
        nowIso,
      });
      changed = true;
    }
  }

  const selKey = String(selectedDayIndex);
  const selectedExisting = existingWeekly[selKey];
  const selectedTargets = dayTargetsMap[selectedDayIndex];

  const prefsChangedForDay =
    (options?.dietType !== undefined && selectedExisting.dietType !== options.dietType) ||
    (options?.mealsPerDay !== undefined && selectedExisting.mealsPerDay !== options.mealsPerDay) ||
    (options?.allergies !== undefined && selectedExisting.allergies !== options.allergies);

  const shouldGenerateSelectedWithAi =
    Boolean(options?.forceRegenerate) ||
    prefsChangedForDay ||
    !existing ||
    (!selectedExisting.aiPowered && !selectedExisting.isCustomized && !existing.aiPowered);

  if (shouldGenerateSelectedWithAi) {
    const generated = await generateMealsWithGemini({
      userName: userRow?.name || 'Athlete',
      dayName: DAY_NAMES[selectedDayIndex],
      workoutFocus: selectedTargets.workoutFocus,
      dietType: baseDietType,
      mealsPerDay: baseMealsPerDay,
      allergies: baseAllergies,
      targets: selectedTargets,
      dayIndex: selectedDayIndex,
    });

    existingWeekly[selKey] = {
      dayIndex: selectedDayIndex,
      dayName: DAY_NAMES[selectedDayIndex],
      dietType: baseDietType,
      mealsPerDay: baseMealsPerDay,
      allergies: baseAllergies,
      calories: selectedTargets.calories,
      proteinG: selectedTargets.proteinG,
      carbsG: selectedTargets.carbsG,
      fatsG: selectedTargets.fatsG,
      waterLiters: selectedTargets.waterLiters,
      workoutFocus: selectedTargets.workoutFocus,
      meals: generated.meals,
      coachingTip: generated.coachingTip,
      aiPowered: generated.aiPowered,
      isCustomized: false,
      updatedAt: nowIso,
    };
    changed = true;
  }

  const todayKey = String(getTodayDayIndex());
  const todayPlan = existingWeekly[todayKey] || existingWeekly[selKey];

  if (changed || !existing) {
    await db
      .insert(dietPlans)
      .values({
        userId,
        dietType: todayPlan.dietType,
        mealsPerDay: todayPlan.mealsPerDay,
        allergies: todayPlan.allergies,
        dailyCalories: todayPlan.calories,
        proteinTargetG: todayPlan.proteinG,
        carbsTargetG: todayPlan.carbsG,
        fatsTargetG: todayPlan.fatsG,
        waterLiters: todayPlan.waterLiters,
        mealsJson: todayPlan.meals,
        weeklyPlansJson: existingWeekly,
        coachingTip: todayPlan.coachingTip,
        aiPowered: todayPlan.aiPowered,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: dietPlans.userId,
        set: {
          dietType: todayPlan.dietType,
          mealsPerDay: todayPlan.mealsPerDay,
          allergies: todayPlan.allergies,
          dailyCalories: todayPlan.calories,
          proteinTargetG: todayPlan.proteinG,
          carbsTargetG: todayPlan.carbsG,
          fatsTargetG: todayPlan.fatsG,
          waterLiters: todayPlan.waterLiters,
          mealsJson: todayPlan.meals,
          weeklyPlansJson: existingWeekly,
          coachingTip: todayPlan.coachingTip,
          aiPowered: todayPlan.aiPowered,
          updatedAt: now,
        },
      });
  }

  return formatPlanResponse({
    selectedDayIndex,
    weeklyDays: existingWeekly,
    weightKg: selectedTargets.weightKg,
    weightSource: selectedTargets.weightSource,
    bmi: selectedTargets.bmi,
    goal: selectedTargets.goal,
  });
}

export async function saveCustomDayDietPlan(
  userId: string,
  payload: {
    dayIndex: number;
    meals?: DietMealItem[];
    dietType?: DietType;
    allergies?: string;
    calories?: number;
    proteinG?: number;
    carbsG?: number;
    fatsG?: number;
    syncMacrosFromMeals?: boolean;
    resetToSuggested?: boolean;
  },
) {
  const dayIndex = normalizeDayIndex(payload.dayIndex);

  if (payload.resetToSuggested) {
    return getOrCreateDietPlanForUser(userId, {
      dayIndex,
      forceRegenerate: true,
      dietType: payload.dietType,
      allergies: payload.allergies,
    });
  }

  // Ensure row & weekly structure exist first
  const current = await getOrCreateDietPlanForUser(userId, { dayIndex });
  const weeklyDays: Record<string, DietDayPlan> = { ...current.weeklyDays };
  const key = String(dayIndex);
  const existingDay = weeklyDays[key];
  const now = new Date();
  const nowIso = now.toISOString();

  const updatedMeals = payload.meals && payload.meals.length > 0 ? payload.meals : existingDay.meals;
  const shouldSync = payload.syncMacrosFromMeals !== false && Boolean(payload.meals?.length);

  const sumCalories = shouldSync
    ? updatedMeals.reduce((sum, m) => sum + (Number(m.calories) || 0), 0)
    : existingDay.calories;
  const sumProtein = shouldSync
    ? updatedMeals.reduce((sum, m) => sum + (Number(m.proteinG) || 0), 0)
    : existingDay.proteinG;
  const sumCarbs = shouldSync
    ? updatedMeals.reduce((sum, m) => sum + (Number(m.carbsG) || 0), 0)
    : existingDay.carbsG;
  const sumFats = shouldSync
    ? updatedMeals.reduce((sum, m) => sum + (Number(m.fatsG) || 0), 0)
    : existingDay.fatsG;

  const updatedDay: DietDayPlan = {
    ...existingDay,
    dayIndex,
    dayName: DAY_NAMES[dayIndex],
    dietType: payload.dietType ?? existingDay.dietType,
    mealsPerDay: updatedMeals.length,
    allergies: payload.allergies !== undefined ? payload.allergies : existingDay.allergies,
    calories: payload.calories ?? Math.max(200, Math.round(sumCalories)),
    proteinG: payload.proteinG ?? Math.max(0, Math.round(sumProtein)),
    carbsG: payload.carbsG ?? Math.max(0, Math.round(sumCarbs)),
    fatsG: payload.fatsG ?? Math.max(0, Math.round(sumFats)),
    meals: updatedMeals,
    coachingTip: `Custom ${DAY_NAMES[dayIndex]} plan saved (${updatedMeals.length} meals). Tap Refresh anytime for an AI alternative.`,
    aiPowered: false,
    isCustomized: true,
    updatedAt: nowIso,
  };

  weeklyDays[key] = updatedDay;

  const todayPlan = weeklyDays[String(getTodayDayIndex())] || updatedDay;

  await db
    .update(dietPlans)
    .set({
      dietType: todayPlan.dietType,
      mealsPerDay: todayPlan.mealsPerDay,
      allergies: todayPlan.allergies,
      dailyCalories: todayPlan.calories,
      proteinTargetG: todayPlan.proteinG,
      carbsTargetG: todayPlan.carbsG,
      fatsTargetG: todayPlan.fatsG,
      waterLiters: todayPlan.waterLiters,
      mealsJson: todayPlan.meals,
      weeklyPlansJson: weeklyDays,
      coachingTip: todayPlan.coachingTip,
      aiPowered: todayPlan.aiPowered,
      updatedAt: now,
    })
    .where(eq(dietPlans.userId, userId));

  return formatPlanResponse({
    selectedDayIndex: dayIndex,
    weeklyDays,
    weightKg: current.weightKg,
    weightSource: current.weightSource,
    bmi: current.bmi,
    goal: current.goal,
  });
}
