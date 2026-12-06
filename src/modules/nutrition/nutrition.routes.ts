import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authGuard } from '../../middleware/authGuard.js';
import { fail, ok } from '../../utils/response.js';
import {
  getOrCreateDietPlanForUser,
  mealItemSchema,
  saveCustomDayDietPlan,
} from './nutrition.service.js';

const getPlanQuerySchema = z.object({
  dayIndex: z.coerce.number().int().min(0).max(6).optional(),
});

const preferencesSchema = z.object({
  dayIndex: z.coerce.number().int().min(0).max(6).optional(),
  dietType: z.enum(['non_veg', 'eggetarian', 'veg', 'vegan']),
  mealsPerDay: z.coerce.number().int().min(3).max(5).default(4),
  allergies: z.string().trim().max(200).optional().default(''),
  applyToAllDays: z.boolean().optional().default(false),
});

const generateSchema = z
  .object({
    dayIndex: z.coerce.number().int().min(0).max(6).optional(),
  })
  .optional()
  .default({});

const updateDaySchema = z.object({
  dayIndex: z.coerce.number().int().min(0).max(6),
  dietType: z.enum(['non_veg', 'eggetarian', 'veg', 'vegan']).optional(),
  allergies: z.string().trim().max(200).optional(),
  meals: z.array(mealItemSchema).min(1).max(8).optional(),
  calories: z.coerce.number().int().min(500).max(7000).optional(),
  proteinG: z.coerce.number().int().min(10).max(500).optional(),
  carbsG: z.coerce.number().int().min(0).max(900).optional(),
  fatsG: z.coerce.number().int().min(0).max(350).optional(),
  syncMacrosFromMeals: z.boolean().optional().default(true),
  resetToSuggested: z.boolean().optional().default(false),
});

export async function nutritionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get(
    '/nutrition/plan',
    {
      schema: {
        tags: ['Nutrition & Diet'],
        summary: 'Get personalized daily calories, macros, and 7-day meal plan',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = getPlanQuerySchema.safeParse(request.query || {});
      const plan = await getOrCreateDietPlanForUser(request.userId!, {
        dayIndex: parsed.success ? parsed.data.dayIndex : undefined,
      });
      return reply.status(200).send(ok(plan));
    },
  );

  app.put(
    '/nutrition/preferences',
    {
      schema: {
        tags: ['Nutrition & Diet'],
        summary: 'Update diet type, meals per day, and allergies for a day (or whole week)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = preferencesSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid diet preferences', parsed.error.issues));
      }

      const plan = await getOrCreateDietPlanForUser(request.userId!, {
        dayIndex: parsed.data.dayIndex,
        forceRegenerate: true,
        dietType: parsed.data.dietType,
        mealsPerDay: parsed.data.mealsPerDay,
        allergies: parsed.data.allergies,
        applyToAllDays: parsed.data.applyToAllDays,
      });

      return reply.status(200).send(ok(plan));
    },
  );

  app.put(
    '/nutrition/day',
    {
      schema: {
        tags: ['Nutrition & Diet'],
        summary: 'Save custom meals/macros for a specific day of the week (0=Mon..6=Sun)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = updateDaySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid custom day diet payload', parsed.error.issues));
      }

      const plan = await saveCustomDayDietPlan(request.userId!, parsed.data);
      return reply.status(200).send(ok(plan));
    },
  );

  app.post(
    '/nutrition/plan/generate',
    {
      schema: {
        tags: ['Nutrition & Diet'],
        summary: 'Suggest fresh meals for the selected day using Gemini AI and current metrics',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = generateSchema.safeParse(request.body || {});
      const plan = await getOrCreateDietPlanForUser(request.userId!, {
        dayIndex: parsed.success ? parsed.data.dayIndex : undefined,
        forceRegenerate: true,
      });
      return reply.status(200).send(ok(plan));
    },
  );
}
