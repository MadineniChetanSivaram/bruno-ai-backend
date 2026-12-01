import { and, desc, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { constraints } from '../../db/schema.js';
import { authGuard } from '../../middleware/authGuard.js';
import { fail, ok } from '../../utils/response.js';

const idParamSchema = z.object({ id: z.string().uuid() });

const createConstraintSchema = z.object({
  jointArea: z.string().trim().min(1).max(120),
  restrictionType: z.string().trim().min(1).max(120).optional().default('pain'),
  notes: z.string().trim().max(1000).optional(),
  isActive: z.boolean().optional().default(true),
});

const syncConstraintsSchema = z.object({
  jointAreas: z.array(z.string().trim().min(1).max(120)),
});

export async function constraintsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get(
    '/constraints',
    {
      schema: {
        tags: ['Physical Constraints'],
        summary: 'List active physical joint constraints',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const list = await db
        .select()
        .from(constraints)
        .where(
          and(
            eq(constraints.userId, request.userId!),
            eq(constraints.isActive, true),
            isNull(constraints.deletedAt),
          ),
        )
        .orderBy(desc(constraints.createdAt));

      return reply.status(200).send(ok(list));
    },
  );

  app.post(
    '/constraints',
    {
      schema: {
        tags: ['Physical Constraints'],
        summary: 'Add physical joint constraint',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = createConstraintSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid request body', parsed.error.issues));
      }

      const { jointArea, restrictionType, notes, isActive } = parsed.data;

      // Avoid duplicates for the same jointArea
      const [existing] = await db
        .select()
        .from(constraints)
        .where(
          and(
            eq(constraints.userId, request.userId!),
            eq(constraints.jointArea, jointArea),
            isNull(constraints.deletedAt),
          ),
        )
        .limit(1);

      if (existing) {
        const [updated] = await db
          .update(constraints)
          .set({ isActive: true, restrictionType, notes: notes ?? existing.notes, updatedAt: new Date() })
          .where(eq(constraints.id, existing.id))
          .returning();
        return reply.status(200).send(ok(updated));
      }

      const [created] = await db
        .insert(constraints)
        .values({
          userId: request.userId!,
          jointArea,
          restrictionType,
          notes: notes ?? `Protected by Bruno AI for ${jointArea}`,
          isActive,
        })
        .returning();

      return reply.status(201).send(ok(created));
    },
  );

  app.put(
    '/constraints/sync',
    {
      schema: {
        tags: ['Physical Constraints'],
        summary: 'Replace active joint constraints with provided list',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = syncConstraintsSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid request body', parsed.error.issues));
      }

      const uniqueJoints = Array.from(new Set(parsed.data.jointAreas));

      await db
        .update(constraints)
        .set({ deletedAt: new Date(), isActive: false, updatedAt: new Date() })
        .where(and(eq(constraints.userId, request.userId!), isNull(constraints.deletedAt)));

      if (uniqueJoints.length === 0) {
        return reply.status(200).send(ok([]));
      }

      const inserted = await db
        .insert(constraints)
        .values(
          uniqueJoints.map((jointArea) => ({
            userId: request.userId!,
            jointArea,
            restrictionType: 'pain',
            notes: `Protected by Bruno AI for ${jointArea}`,
            isActive: true,
          })),
        )
        .returning();

      return reply.status(200).send(ok(inserted));
    },
  );

  app.delete(
    '/constraints/:id',
    {
      schema: {
        tags: ['Physical Constraints'],
        summary: 'Remove physical joint constraint',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedId = idParamSchema.safeParse(request.params);
      if (!parsedId.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid constraint id', parsedId.error.issues));
      }

      const [deleted] = await db
        .update(constraints)
        .set({ deletedAt: new Date(), isActive: false, updatedAt: new Date() })
        .where(
          and(
            eq(constraints.id, parsedId.data.id),
            eq(constraints.userId, request.userId!),
            isNull(constraints.deletedAt),
          ),
        )
        .returning({ id: constraints.id });

      if (!deleted) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Constraint not found', []));
      }

      return reply.status(200).send(ok({ deleted: true, id: deleted.id }));
    },
  );
}
