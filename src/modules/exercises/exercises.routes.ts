import crypto from 'node:crypto';
import { and, asc, eq, ilike, isNull, or } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../../db/connection.js';
import { constraints, exercises, gymProfiles } from '../../db/schema.js';
import { authGuard } from '../../middleware/authGuard.js';
import { isEquipmentAvailable, isSafeFromInjuries } from '../../services/biomechanics.js';
import { fail, ok } from '../../utils/response.js';

const exerciseQuerySchema = z.object({
  gymProfileId: z.string().uuid().optional(),
  movementPattern: z.string().optional(),
  primaryMuscleGroup: z.string().optional(),
  requiredEquipment: z.string().optional(),
  q: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1500).optional().default(1200),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

const createExerciseSchema = z.object({
  name: z.string().trim().min(1).max(200),
  primaryMuscleGroup: z.string().trim().min(1).default('chest'),
  movementPattern: z.string().trim().min(1).default('horizontal_push'),
  requiredEquipment: z.string().trim().min(1).default('dumbbell'),
  contraindicatedInjuries: z.array(z.string()).optional().default([]),
  defaultSets: z.coerce.number().int().min(1).max(12).optional().default(3),
  defaultRepsMin: z.coerce.number().int().min(1).max(100).optional().default(8),
  defaultRepsMax: z.coerce.number().int().min(1).max(100).optional().default(12),
  defaultRpe: z.coerce.number().min(1).max(10).optional().default(8),
  isCompound: z.boolean().optional().default(true),
  cueNote: z.string().max(1000).optional().default('Custom lifter exercise.'),
});

export async function exercisesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get(
    '/exercises',
    {
      schema: {
        tags: ['Exercises'],
        summary: 'List constraint-aware and equipment-filtered exercises',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = exerciseQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid query parameters', parsed.error.issues));
      }

      const {
        gymProfileId,
        movementPattern,
        primaryMuscleGroup,
        requiredEquipment,
        q,
        limit,
        offset,
      } = parsed.data;

      const conditions = [
        or(isNull(exercises.userId), eq(exercises.userId, request.userId!)),
      ];

      if (movementPattern && movementPattern !== 'all') {
        conditions.push(eq(exercises.movementPattern, movementPattern));
      }
      if (primaryMuscleGroup && primaryMuscleGroup !== 'all') {
        conditions.push(eq(exercises.primaryMuscleGroup, primaryMuscleGroup));
      }
      if (requiredEquipment && requiredEquipment !== 'all') {
        conditions.push(eq(exercises.requiredEquipment, requiredEquipment));
      }
      if (q && q.trim()) {
        conditions.push(ilike(exercises.name, `%${q.trim()}%`));
      }

      const allRows = await db
        .select()
        .from(exercises)
        .where(and(...conditions))
        .orderBy(asc(exercises.name));

      const activeConstraints = await db
        .select()
        .from(constraints)
        .where(
          and(
            eq(constraints.userId, request.userId!),
            eq(constraints.isActive, true),
            isNull(constraints.deletedAt),
          ),
        );
      const activeJointAreas = activeConstraints.map((c) => c.jointArea);

      let gymProfile = null;
      if (gymProfileId) {
        const [gp] = await db
          .select()
          .from(gymProfiles)
          .where(
            and(
              eq(gymProfiles.id, gymProfileId),
              eq(gymProfiles.userId, request.userId!),
              isNull(gymProfiles.deletedAt),
            ),
          )
          .limit(1);
        gymProfile = gp ?? null;
      }

      let excludedByEquipment = 0;
      let excludedByContraindications = 0;

      const filtered = allRows.filter((ex) => {
        if (gymProfile && !isEquipmentAvailable(ex.requiredEquipment, gymProfile)) {
          excludedByEquipment += 1;
          return false;
        }
        if (!isSafeFromInjuries(ex.contraindicatedInjuries, activeJointAreas)) {
          excludedByContraindications += 1;
          return false;
        }
        return true;
      });

      const paged = filtered.slice(offset, offset + limit);

      return reply.status(200).send(
        ok(paged, {
          totalAvailable: allRows.length,
          totalMatched: filtered.length,
          excludedByEquipment,
          excludedByContraindications,
          equipmentProfileApplied: gymProfile ? gymProfile.name : null,
          activeConstraintsApplied: activeJointAreas,
        }),
      );
    },
  );

  app.get(
    '/exercises/:id',
    {
      schema: {
        tags: ['Exercises'],
        summary: 'Get exercise details by ID',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const [found] = await db
        .select()
        .from(exercises)
        .where(
          and(
            eq(exercises.id, id),
            or(isNull(exercises.userId), eq(exercises.userId, request.userId!)),
          ),
        )
        .limit(1);

      if (!found) {
        return reply
          .status(404)
          .send(fail('RESOURCE_NOT_FOUND', 'Exercise not found', []));
      }

      return reply.status(200).send(ok(found));
    },
  );

  app.post(
    '/exercises',
    {
      schema: {
        tags: ['Exercises'],
        summary: 'Create a custom user exercise',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = createExerciseSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid exercise payload', parsed.error.issues));
      }

      const id = `custom_${crypto.randomUUID().slice(0, 8)}`;
      const [created] = await db
        .insert(exercises)
        .values({
          id,
          userId: request.userId!,
          name: parsed.data.name,
          primaryMuscleGroup: parsed.data.primaryMuscleGroup,
          secondaryMuscleGroups: [],
          movementPattern: parsed.data.movementPattern,
          requiredEquipment: parsed.data.requiredEquipment,
          contraindicatedInjuries: parsed.data.contraindicatedInjuries,
          defaultRepsMin: parsed.data.defaultRepsMin,
          defaultRepsMax: parsed.data.defaultRepsMax,
          defaultSets: parsed.data.defaultSets,
          defaultRpe: parsed.data.defaultRpe,
          isCompound: parsed.data.isCompound,
          cueNote: parsed.data.cueNote,
          instructionSteps: [],
        })
        .returning();

      return reply.status(201).send(ok(created));
    },
  );
}
