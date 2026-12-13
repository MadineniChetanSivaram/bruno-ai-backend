import { and, asc, desc, eq, isNull, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { db, pool } from '../../db/connection.js';
import { coachMessages, users, workoutSessions } from '../../db/schema.js';
import { authGuard } from '../../middleware/authGuard.js';
import { fail, ok } from '../../utils/response.js';
import { getUserAnalyticsSnapshot } from '../analytics/analytics.routes.js';
import { getRecoverySummaryForUser } from '../overload/overload.routes.js';
import { getActiveProgramForUser } from '../programs/programs.service.js';
import {
  COACH_MODEL,
  type CoachMediaAttachment,
  runCoachChatTurn,
} from './coach.service.js';

const mediaItemSchema = z.object({
  kind: z.enum(['image', 'video', 'audio', 'document']),
  mimeType: z.string().trim().min(3).max(120),
  data: z.string().min(1),
  fileName: z.string().trim().max(255).optional(),
});

const chatSchema = z.object({
  message: z.string().trim().max(2000).optional().default(''),
  sessionId: z.string().trim().min(1).max(128).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
  media: z.array(mediaItemSchema).max(3).optional(),
});

const SUPPORTED_DOC_MIME_PREFIXES = ['text/'];
const SUPPORTED_DOC_EXACT_MIMES = new Set([
  'application/pdf',
  'application/json',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
]);

function inferAttachmentKind(
  mimeType: string,
  fileName?: string,
): 'image' | 'video' | 'audio' | 'document' | null {
  const lower = mimeType.toLowerCase().split(';')[0].trim();
  if (lower.startsWith('image/')) return 'image';
  if (lower.startsWith('video/')) return 'video';
  if (lower.startsWith('audio/')) return 'audio';
  if (
    SUPPORTED_DOC_MIME_PREFIXES.some((p) => lower.startsWith(p)) ||
    SUPPORTED_DOC_EXACT_MIMES.has(lower)
  ) {
    return 'document';
  }
  const lowerName = (fileName || '').toLowerCase();
  if (/\.(pdf|txt|md|csv|json|doc|docx|xls|xlsx|ppt|pptx)$/.test(lowerName)) {
    return 'document';
  }
  if (/\.(mp4|mov|m4v|webm|avi|mkv|3gp)$/.test(lowerName)) return 'video';
  if (/\.(jpg|jpeg|png|webp|heic|heif|gif)$/.test(lowerName)) return 'image';
  if (/\.(m4a|mp3|wav|ogg|aac|webm)$/.test(lowerName)) return 'audio';
  return null;
}

const DEFAULT_MEDIA_PROMPT =
  'Analyze this uploaded photo, video, file, or voice message and help me.';

const historyQuerySchema = z.object({
  sessionId: z.string().trim().min(1).max(128).optional(),
});

const sessionParamSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
});

export async function coachRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get(
    '/coach/status',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Check whether live Gemini LLM AI coaching is active',
        security: [{ bearerAuth: [] }],
      },
    },
    async (_request, reply) => {
      const configured = Boolean(env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim().length > 0);
      return reply.status(200).send(
        ok({
          aiConfigured: configured,
          model: configured ? COACH_MODEL : 'rule-engine',
        }),
      );
    },
  );

  app.get(
    '/coach/sessions',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'List saved Bruno AI coach chat sessions for history drawer',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const result = await pool.query<{
        session_id: string;
        title: string;
        preview: string;
        message_count: number;
        started_at: string;
        last_message_at: string;
      }>(
        `SELECT
          COALESCE(session_id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')) AS session_id,
          COALESCE(
            (ARRAY_AGG(message ORDER BY created_at ASC) FILTER (WHERE sender = 'user'))[1],
            'Coach Bruno Session'
          ) AS title,
          (ARRAY_AGG(message ORDER BY created_at DESC))[1] AS preview,
          COUNT(*)::int AS message_count,
          MIN(created_at) AS started_at,
          MAX(created_at) AS last_message_at
        FROM coach_messages
        WHERE user_id = $1
        GROUP BY COALESCE(session_id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'))
        ORDER BY MAX(created_at) DESC
        LIMIT 30`,
        [request.userId!],
      );

      const sessions = result.rows.map((r) => ({
        sessionId: r.session_id,
        title: r.title.length > 64 ? `${r.title.slice(0, 61)}...` : r.title,
        preview: r.preview.length > 96 ? `${r.preview.slice(0, 93)}...` : r.preview,
        messageCount: r.message_count,
        startedAt: r.started_at,
        lastMessageAt: r.last_message_at,
      }));

      return reply.status(200).send(ok(sessions));
    },
  );

  app.get(
    '/coach/history',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Get persisted Bruno AI coach conversation history (optionally filtered by sessionId)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = historyQuerySchema.safeParse(request.query);
      const sessionId = parsed.success ? parsed.data.sessionId : undefined;

      const isLegacyDateKey = sessionId ? /^\d{4}-\d{2}-\d{2}$/.test(sessionId) : false;

      const whereClause = !sessionId
        ? eq(coachMessages.userId, request.userId!)
        : isLegacyDateKey
          ? and(
              eq(coachMessages.userId, request.userId!),
              or(
                eq(coachMessages.sessionId, sessionId),
                and(
                  isNull(coachMessages.sessionId),
                  sql`to_char(${coachMessages.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ${sessionId}`,
                ),
              ),
            )
          : and(
              eq(coachMessages.userId, request.userId!),
              eq(coachMessages.sessionId, sessionId),
            );

      const history = await db
        .select()
        .from(coachMessages)
        .where(whereClause)
        .orderBy(asc(coachMessages.createdAt))
        .limit(100);

      return reply.status(200).send(ok(history));
    },
  );

  app.delete(
    '/coach/sessions/:sessionId',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Delete a single saved coach chat session',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const parsed = sessionParamSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid sessionId', parsed.error.issues));
      }

      const { sessionId } = parsed.data;
      const isLegacyDateKey = /^\d{4}-\d{2}-\d{2}$/.test(sessionId);

      await db
        .delete(coachMessages)
        .where(
          isLegacyDateKey
            ? and(
                eq(coachMessages.userId, request.userId!),
                or(
                  eq(coachMessages.sessionId, sessionId),
                  and(
                    isNull(coachMessages.sessionId),
                    sql`to_char(${coachMessages.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ${sessionId}`,
                  ),
                ),
              )
            : and(
                eq(coachMessages.userId, request.userId!),
                eq(coachMessages.sessionId, sessionId),
              ),
        );

      return reply.status(200).send(ok({ deleted: true }));
    },
  );

  app.delete(
    '/coach/history',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Clear Bruno AI coach conversation history',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      await db
        .delete(coachMessages)
        .where(eq(coachMessages.userId, request.userId!));

      return reply.status(200).send(ok({ cleared: true }));
    },
  );

  app.post(
    '/coach/chat',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Chat with Coach Bruno AI (supports text, images, videos & live workout tools)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      if (request.isMultipart()) {
        let message = '';
        let sessionId: string | undefined;
        let context: Record<string, unknown> | undefined;
        const attachments: CoachMediaAttachment[] = [];

        for await (const part of request.parts()) {
          if (part.type === 'file') {
            const mime = (part.mimetype || '').toLowerCase();
            const kind = inferAttachmentKind(mime, part.filename);
            if (!kind) {
              // Consume stream so request finishes cleanly
              await part.toBuffer();
              return reply
                .status(400)
                .send(
                  fail(
                    'VALIDATION_ERROR',
                    'Unsupported file format. Upload an image, video, audio clip, PDF, or text/spreadsheet document.',
                    [],
                  ),
                );
            }
            const buffer = await part.toBuffer();
            if (buffer.byteLength > 0) {
              const effectiveMime =
                mime && mime !== 'application/octet-stream'
                  ? mime
                  : kind === 'document' && (part.filename || '').toLowerCase().endsWith('.pdf')
                    ? 'application/pdf'
                    : kind === 'document'
                      ? 'text/plain'
                      : kind === 'video'
                        ? 'video/mp4'
                        : kind === 'audio'
                          ? 'audio/m4a'
                          : 'image/jpeg';
              attachments.push({
                kind,
                mimeType: effectiveMime,
                buffer,
                fileName: part.filename || undefined,
              });
            }
          } else if (part.fieldname === 'message' && typeof part.value === 'string') {
            message = part.value.trim();
          } else if (part.fieldname === 'sessionId' && typeof part.value === 'string') {
            const trimmed = part.value.trim();
            if (trimmed) sessionId = trimmed;
          } else if (part.fieldname === 'context' && typeof part.value === 'string') {
            try {
              const parsedCtx = JSON.parse(part.value);
              if (parsedCtx && typeof parsedCtx === 'object' && !Array.isArray(parsedCtx)) {
                context = parsedCtx as Record<string, unknown>;
              }
            } catch {
              // Ignore malformed optional context
            }
          }
        }

        if (!message && attachments.length === 0) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Message or media attachment is required', []));
        }

        const result = await runCoachChatTurn({
          userId: request.userId!,
          userMessage: (message || DEFAULT_MEDIA_PROMPT).slice(0, 2000),
          sessionId,
          context,
          attachments,
        });

        return reply.status(200).send(ok(result));
      }

      const parsed = chatSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Invalid message payload', parsed.error.issues));
      }

      const jsonAttachments: CoachMediaAttachment[] = (parsed.data.media || [])
        .map((m) => ({
          kind: m.kind,
          mimeType: m.mimeType,
          buffer: Buffer.from(m.data, 'base64'),
          fileName: m.fileName,
        }))
        .filter((a) => a.buffer.byteLength > 0);

      if (!parsed.data.message && jsonAttachments.length === 0) {
        return reply
          .status(400)
          .send(fail('VALIDATION_ERROR', 'Message or media attachment is required', []));
      }

      const result = await runCoachChatTurn({
        userId: request.userId!,
        userMessage: (parsed.data.message || DEFAULT_MEDIA_PROMPT).slice(0, 2000),
        sessionId: parsed.data.sessionId,
        context: parsed.data.context,
        attachments: jsonAttachments,
      });

      return reply.status(200).send(ok(result));
    },
  );

  app.get(
    '/coach/briefing',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Get pre-session AI briefing for today',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const [activeProgram, recovery, snapshot] = await Promise.all([
        getActiveProgramForUser(request.userId!),
        getRecoverySummaryForUser(request.userId!),
        getUserAnalyticsSnapshot(request.userId!),
      ]);

      const nextRoutine =
        activeProgram?.sessions.find((s) => !s.isCompleted) ||
        activeProgram?.sessions[0] ||
        null;

      return reply.status(200).send(
        ok({
          nextRoutine,
          readinessScore: recovery.readinessScore,
          isDeloadNeeded: recovery.isDeloadNeeded,
          currentStreakDays: snapshot.currentStreakDays,
          tip: recovery.recommendation,
        }),
      );
    },
  );

  app.get(
    '/coach/weekly-review',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Get real weekly volume breakdown, adherence score, and Bruno verdict',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const [snapshot, recovery, activeProgram, userRow] = await Promise.all([
        getUserAnalyticsSnapshot(request.userId!),
        getRecoverySummaryForUser(request.userId!),
        getActiveProgramForUser(request.userId!),
        db
          .select()
          .from(users)
          .where(eq(users.id, request.userId!))
          .limit(1),
      ]);

      const targetDays = userRow[0]?.daysPerWeek ?? 4;
      const consistencyScore = Math.min(
        100,
        Math.round((snapshot.thisWeekWorkoutsCount / Math.max(1, targetDays)) * 100),
      );

      const volumeByMuscle: Record<string, number> = {
        chest: 0,
        back: 0,
        quads: 0,
        hamstrings: 0,
        shoulders: 0,
        biceps: 0,
        triceps: 0,
        calves: 0,
        core: 0,
      };

      const weekSessions =
        activeProgram?.sessions.filter(
          (s) => s.weekNumber === (activeProgram.currentWeek || 1) && s.isCompleted,
        ) || [];

      for (const s of weekSessions) {
        for (const ex of s.exercises) {
          const reps = ex.actualRepsAchieved || 8;
          const wt = ex.actualWeightKg || ex.targetWeightKg;
          const vol = ex.targetSets * reps * wt;
          volumeByMuscle[ex.primaryMuscle] =
            (volumeByMuscle[ex.primaryMuscle] || 0) + Math.round(vol);
        }
      }

      let brunoVerdict =
        'Log your first session this week so Bruno can calibrate your progressive overload trajectory.';
      if (recovery.isDeloadNeeded) {
        brunoVerdict =
          'Systemic fatigue or joint soreness detected — Bruno recommends dropping loads by 30% for recovery.';
      } else if (consistencyScore >= 100) {
        brunoVerdict =
          'Flawless weekly execution! Every target session hit — progression unlocked for next week.';
      } else if (snapshot.thisWeekWorkoutsCount > 0) {
        brunoVerdict = `Solid momentum (${snapshot.thisWeekWorkoutsCount}/${targetDays} workouts completed). Stay locked in to complete this week's block.`;
      }

      return reply.status(200).send(
        ok({
          weekNumber: activeProgram?.currentWeek ?? 1,
          totalTonnageMovedKg: snapshot.thisWeekVolumeKg,
          volumeByMuscle,
          brunoVerdict,
          consistencyScore,
          isDeloadTriggered: recovery.isDeloadNeeded,
        }),
      );
    },
  );

  app.get(
    '/coach/mascot-state',
    {
      schema: {
        tags: ['AI Coach'],
        summary: 'Compute Bruno mascot visual state from real adherence and recovery',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const [recent, recovery] = await Promise.all([
        db
          .select()
          .from(workoutSessions)
          .where(
            and(
              eq(workoutSessions.userId, request.userId!),
              eq(workoutSessions.status, 'completed'),
            ),
          )
          .orderBy(desc(workoutSessions.completedAt))
          .limit(1),
        getRecoverySummaryForUser(request.userId!),
      ]);

      let mascotState:
        | 'studying_journal'
        | 'approving_nod'
        | 'chalking_up'
        | 'waiting_watch'
        | 'proud_coach' = 'studying_journal';

      if (recent.length > 0) {
        const lastCompleted = recent[0].completedAt || recent[0].startedAt;
        const hoursSince = (Date.now() - lastCompleted.getTime()) / (1000 * 60 * 60);
        if (hoursSince <= 6) {
          mascotState = 'proud_coach';
        } else if (hoursSince >= 72) {
          mascotState = 'waiting_watch';
        } else if (recovery.readinessScore >= 80) {
          mascotState = 'approving_nod';
        }
      }

      return reply.status(200).send(ok({ mascotState, readinessScore: recovery.readinessScore }));
    },
  );
}
