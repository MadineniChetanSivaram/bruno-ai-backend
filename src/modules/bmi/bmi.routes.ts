import { desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { bmiLogs, users } from '../../db/schema.js';
import { authGuard } from '../../middleware/authGuard.js';
import { fail, ok } from '../../utils/response.js';

const logBmiSchema = z.object({
  weightKg: z.coerce.number().positive().max(400),
  heightCm: z.coerce.number().positive().max(300),
  unit: z.enum(['kg', 'lbs']).optional().default('kg'),
});

function computeBmiCategory(bmi: number): string {
  if (bmi < 18.5) return 'underweight';
  if (bmi <= 24.9) return 'normal';
  if (bmi <= 29.9) return 'overweight';
  return 'obese';
}

export async function bmiRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get(
    '/bmi',
    {
      schema: {
        tags: ['Body Metrics'],
        summary: 'Get user BMI history and latest body measurements',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const logs = await db
        .select()
        .from(bmiLogs)
        .where(eq(bmiLogs.userId, request.userId!))
        .orderBy(desc(bmiLogs.loggedAt))
        .limit(20);

      return reply.status(200).send(
        ok({
          latest: logs[0] || null,
          history: logs,
        }),
      );
    },
  );

  app.post(
    '/bmi',
    {
      schema: {
        tags: ['Body Metrics'],
        summary: 'Log weekly BMI & body measurements',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = logBmiSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid BMI payload', parsed.error.issues));
      }

      const { weightKg, heightCm, unit } = parsed.data;
      const heightM = heightCm / 100;
      const bmi = Number((weightKg / (heightM * heightM)).toFixed(1));
      const category = computeBmiCategory(bmi);

      const [created] = await db
        .insert(bmiLogs)
        .values({
          userId: request.userId!,
          weightKg,
          heightCm,
          bmi,
          category,
          unit,
        })
        .returning();

      await db
        .update(users)
        .set({ weightKg, heightCm, updatedAt: new Date() })
        .where(eq(users.id, request.userId!));

      return reply.status(201).send(ok(created));
    },
  );
}
