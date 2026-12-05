import { and, desc, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { gymProfiles } from '../../db/schema.js';
import { authGuard } from '../../middleware/authGuard.js';
import { fail, ok } from '../../utils/response.js';

const idParamSchema = z.object({ id: z.string().uuid() });

const createGymSchema = z.object({
  name: z.string().trim().min(1).max(255),
  environmentType: z.enum(['commercial', 'apartment', 'home']).default('commercial'),
  maxDumbbellWeightKg: z.coerce.number().min(0).max(200).nullable().optional().default(50),
  hasBarbell: z.boolean().optional().default(true),
  hasSquatRack: z.boolean().optional().default(true),
  hasBench: z.boolean().optional().default(true),
  hasCableStack: z.boolean().optional().default(true),
  hasSmithMachine: z.boolean().optional().default(false),
  hasPullupBar: z.boolean().optional().default(true),
  hasAdjustableBench: z.boolean().optional().default(true),
  hasDumbbells: z.boolean().optional().default(true),
  isDefault: z.boolean().optional().default(false),
});

const updateGymSchema = createGymSchema.partial();

export async function gymProfilesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get(
    '/gym-profiles',
    {
      schema: {
        tags: ['Gym Profiles'],
        summary: 'List user gym equipment profiles',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const list = await db
        .select()
        .from(gymProfiles)
        .where(and(eq(gymProfiles.userId, request.userId!), isNull(gymProfiles.deletedAt)))
        .orderBy(desc(gymProfiles.isDefault), desc(gymProfiles.createdAt));

      return reply.status(200).send(ok(list));
    },
  );

  app.post(
    '/gym-profiles',
    {
      schema: {
        tags: ['Gym Profiles'],
        summary: 'Create gym equipment profile',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = createGymSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid request body', parsed.error.issues));
      }

      const data = parsed.data;

      const existingGyms = await db
        .select()
        .from(gymProfiles)
        .where(
          and(
            eq(gymProfiles.userId, request.userId!),
            eq(gymProfiles.environmentType, data.environmentType),
            isNull(gymProfiles.deletedAt),
          ),
        );

      const normalizedName = data.name.trim().toLowerCase();
      const duplicate = existingGyms.find(
        (g) => g.name.trim().toLowerCase() === normalizedName,
      );

      if (data.isDefault) {
        await db
          .update(gymProfiles)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(and(eq(gymProfiles.userId, request.userId!), isNull(gymProfiles.deletedAt)));
      }

      if (duplicate) {
        const [updated] = await db
          .update(gymProfiles)
          .set({
            maxDumbbellWeightKg: data.maxDumbbellWeightKg ?? duplicate.maxDumbbellWeightKg,
            hasBarbell: data.hasBarbell,
            hasSquatRack: data.hasSquatRack,
            hasBench: data.hasBench,
            hasCableStack: data.hasCableStack,
            hasSmithMachine: data.hasSmithMachine,
            hasPullupBar: data.hasPullupBar,
            hasAdjustableBench: data.hasAdjustableBench,
            hasDumbbells: data.hasDumbbells,
            isDefault: data.isDefault ? true : duplicate.isDefault,
            updatedAt: new Date(),
          })
          .where(eq(gymProfiles.id, duplicate.id))
          .returning();

        return reply.status(200).send(ok(updated));
      }

      const [created] = await db
        .insert(gymProfiles)
        .values({
          userId: request.userId!,
          name: data.name,
          environmentType: data.environmentType,
          maxDumbbellWeightKg: data.maxDumbbellWeightKg ?? 50,
          hasBarbell: data.hasBarbell,
          hasSquatRack: data.hasSquatRack,
          hasBench: data.hasBench,
          hasCableStack: data.hasCableStack,
          hasSmithMachine: data.hasSmithMachine,
          hasPullupBar: data.hasPullupBar,
          hasAdjustableBench: data.hasAdjustableBench,
          hasDumbbells: data.hasDumbbells,
          isDefault: data.isDefault,
        })
        .returning();

      return reply.status(201).send(ok(created));
    },
  );

  app.put(
    '/gym-profiles/:id',
    {
      schema: {
        tags: ['Gym Profiles'],
        summary: 'Update gym equipment profile',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedId = idParamSchema.safeParse(request.params);
      if (!parsedId.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid gym profile id', parsedId.error.issues));
      }

      const parsedBody = updateGymSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid request body', parsedBody.error.issues));
      }

      const [existing] = await db
        .select()
        .from(gymProfiles)
        .where(
          and(
            eq(gymProfiles.id, parsedId.data.id),
            eq(gymProfiles.userId, request.userId!),
            isNull(gymProfiles.deletedAt),
          ),
        )
        .limit(1);

      if (!existing) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Gym profile not found', []));
      }

      if (parsedBody.data.isDefault) {
        await db
          .update(gymProfiles)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(and(eq(gymProfiles.userId, request.userId!), isNull(gymProfiles.deletedAt)));
      }

      const [updated] = await db
        .update(gymProfiles)
        .set({ ...parsedBody.data, updatedAt: new Date() })
        .where(eq(gymProfiles.id, existing.id))
        .returning();

      return reply.status(200).send(ok(updated));
    },
  );

  app.delete(
    '/gym-profiles/:id',
    {
      schema: {
        tags: ['Gym Profiles'],
        summary: 'Delete gym equipment profile',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsedId = idParamSchema.safeParse(request.params);
      if (!parsedId.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid gym profile id', parsedId.error.issues));
      }

      const [deleted] = await db
        .update(gymProfiles)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(gymProfiles.id, parsedId.data.id),
            eq(gymProfiles.userId, request.userId!),
            isNull(gymProfiles.deletedAt),
          ),
        )
        .returning({ id: gymProfiles.id });

      if (!deleted) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Gym profile not found', []));
      }

      return reply.status(200).send(ok({ deleted: true, id: deleted.id }));
    },
  );
}
