import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authGuard } from '../../middleware/authGuard.js';
import { fail, ok } from '../../utils/response.js';
import { createAndSendNotification } from '../notifications/notifications.service.js';
import { getOrCreateDietPlanForUser } from './nutrition.service.js';

const preferencesSchema = z.object({
  dietType: z.enum(['non_veg', 'eggetarian', 'veg', 'vegan']),
  mealsPerDay: z.coerce.number().int().min(3).max(5).default(4),
  allergies: z.string().trim().max(200).optional().default(''),
});

export async function nutritionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get(
    '/nutrition/plan',
    {
      schema: {
        tags: ['Nutrition & Diet'],
        summary: 'Get personalized daily calories, macros, and meal plan',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const plan = await getOrCreateDietPlanForUser(request.userId!);
      return reply.status(200).send(ok(plan));
    },
  );

  app.put(
    '/nutrition/preferences',
    {
      schema: {
        tags: ['Nutrition & Diet'],
        summary: 'Update diet type, meals per day, and allergies, and recalibrate plan',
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
        forceRegenerate: true,
        dietType: parsed.data.dietType,
        mealsPerDay: parsed.data.mealsPerDay,
        allergies: parsed.data.allergies,
      });

      void createAndSendNotification({
        userId: request.userId!,
        type: 'diet_update',
        title: 'Diet Plan Updated',
        body: `Updated to ${plan.dietType.replace('_', '-').toUpperCase()} (${plan.mealsPerDay} meals/day).`,
        data: { screen: 'plan', subTab: 'diet' },
      });

      return reply.status(200).send(ok(plan));
    },
  );

  app.post(
    '/nutrition/plan/generate',
    {
      schema: {
        tags: ['Nutrition & Diet'],
        summary: 'Regenerate meal plan using Gemini AI and current metrics',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const plan = await getOrCreateDietPlanForUser(request.userId!, {
        forceRegenerate: true,
      });
      void createAndSendNotification({
        userId: request.userId!,
        type: 'diet_update',
        title: 'Diet Plan Updated',
        body: `Updated to ${plan.dietType.replace('_', '-').toUpperCase()} (${plan.mealsPerDay} meals/day).`,
        data: { screen: 'plan', subTab: 'diet' },
      });

      return reply.status(200).send(ok(plan));
    },
  );
}
