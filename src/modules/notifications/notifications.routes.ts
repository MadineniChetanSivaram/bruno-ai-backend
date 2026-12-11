import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { adminGuard } from '../../middleware/adminGuard.js';
import { authGuard } from '../../middleware/authGuard.js';
import { fail, ok } from '../../utils/response.js';
import {
  broadcastNotification,
  createAndSendNotificationWithReport,
  deleteUserNotifications,
  dispatchScheduledDailyReminders,
  getNotificationPreferences,
  getUnreadNotificationCount,
  listUserNotifications,
  markNotificationsRead,
  registerExpoPushToken,
  removeExpoPushToken,
  updateNotificationPreferences,
} from './notifications.service.js';

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional().default(25),
  unreadOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

const markReadSchema = z.object({
  notificationId: z.string().uuid().optional(),
  all: z.boolean().optional(),
});

const preferencesPatchSchema = z.object({
  pushEnabled: z.boolean().optional(),
  workoutReminders: z.boolean().optional(),
  dietReminders: z.boolean().optional(),
  coachUpdates: z.boolean().optional(),
  reminderHour: z.coerce.number().int().min(0).max(23).optional(),
  reminderMinute: z.coerce.number().int().min(0).max(59).optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
});

const pushTokenSchema = z.object({
  token: z
    .string()
    .trim()
    .min(20, 'Must be a valid push token')
    .max(512),
  platform: z.enum(['ios', 'android', 'web']).optional().default('android'),
});

const deletePushTokenSchema = z.object({
  token: z.string().trim().min(10).max(512),
});

const idParamSchema = z.object({
  id: z.string().uuid(),
});

const deleteQuerySchema = z.object({
  scope: z.enum(['read', 'all']).optional().default('all'),
});

const sendCustomSchema = z.object({
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(500),
  type: z
    .enum(['workout_reminder', 'diet_update', 'overload_pr', 'coach_tip', 'streak', 'system'])
    .optional()
    .default('coach_tip'),
  screen: z
    .enum(['today', 'plan', 'ai', 'stats', 'profile'])
    .optional()
    .default('today'),
});

async function broadcastGuard(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const expectedSecret = (process.env.BROADCAST_SECRET || env.BROADCAST_SECRET || '').trim();
  const providedRaw = request.headers['x-broadcast-key'];
  const provided = typeof providedRaw === 'string' ? providedRaw.trim() : '';

  if (expectedSecret && provided) {
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expectedSecret, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return;
    }
  }

  await adminGuard(request, reply);
}
export async function notificationsRoutes(app: FastifyInstance): Promise<void> {
  // Cron / scheduled trigger (allows x-cron-secret OR authenticated admin/user in dev)
  app.post(
    '/notifications/dispatch-daily',
    {
      schema: {
        tags: ['Notifications'],
        summary: 'Dispatch scheduled daily reminders for matching user timezones',
      },
    },
    async (request, reply) => {
      const expectedSecret = process.env.CRON_SECRET;
      const provided = request.headers['x-cron-secret'];
      if (expectedSecret && provided !== expectedSecret) {
        return reply
          .status(401)
          .send(fail('UNAUTHORIZED', 'Invalid cron secret', []));
      }

      if (!expectedSecret) {
        await authGuard(request, reply);
        if (reply.sent) return;
      }

      const result = await dispatchScheduledDailyReminders();
      return reply.status(200).send(ok(result));
    },
  );

  app.register(async (authed) => {
    authed.addHook('preHandler', authGuard);

    authed.get(
      '/notifications',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'List notifications, unread count, and preferences',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const parsed = listQuerySchema.safeParse(request.query);
        if (!parsed.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid query params', parsed.error.issues));
        }

        const result = await listUserNotifications(request.userId!, {
          limit: parsed.data.limit,
          unreadOnly: parsed.data.unreadOnly,
        });
        return reply.status(200).send(ok(result));
      },
    );

    authed.get(
      '/notifications/unread-count',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Get unread notification count',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const unreadCount = await getUnreadNotificationCount(request.userId!);
        return reply.status(200).send(ok({ unreadCount }));
      },
    );

    authed.post(
      '/notifications/read',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Mark one notification or all notifications as read',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const parsed = markReadSchema.safeParse(request.body ?? {});
        if (!parsed.success || (!parsed.data.all && !parsed.data.notificationId)) {
          return reply
            .status(400)
            .send(
              fail(
                'VALIDATION_ERROR',
                'Provide notificationId or all: true',
                parsed.success ? [] : parsed.error.issues,
              ),
            );
        }

        const result = await markNotificationsRead(request.userId!, parsed.data);
        return reply.status(200).send(ok(result));
      },
    );

    authed.patch(
      '/notifications/:id/read',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Mark a single notification as read',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const parsedParam = idParamSchema.safeParse(request.params);
        if (!parsedParam.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid notification ID', parsedParam.error.issues));
        }

        const result = await markNotificationsRead(request.userId!, {
          notificationId: parsedParam.data.id,
        });
        return reply.status(200).send(ok(result));
      },
    );

    authed.delete(
      '/notifications/:id',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Delete a single notification',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const parsedParam = idParamSchema.safeParse(request.params);
        if (!parsedParam.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid notification ID', parsedParam.error.issues));
        }

        const result = await deleteUserNotifications(request.userId!, {
          notificationId: parsedParam.data.id,
        });
        return reply.status(200).send(ok(result));
      },
    );

    authed.delete(
      '/notifications',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Clear read or all notifications',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const parsedQuery = deleteQuerySchema.safeParse(request.query);
        const scope = parsedQuery.success ? parsedQuery.data.scope : 'all';
        const result = await deleteUserNotifications(request.userId!, { scope });
        return reply.status(200).send(ok(result));
      },
    );

    authed.get(
      '/notifications/preferences',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Get user notification preferences',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const settings = await getNotificationPreferences(request.userId!);
        return reply.status(200).send(ok(settings));
      },
    );

    authed.put(
      '/notifications/preferences',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Update user notification preferences and reminder schedule',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const parsed = preferencesPatchSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid preferences', parsed.error.issues));
        }

        const settings = await updateNotificationPreferences(
          request.userId!,
          parsed.data,
        );
        return reply.status(200).send(ok(settings));
      },
    );

    authed.post(
      '/notifications/push-token',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Register an Expo push notification token for this device',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const parsed = pushTokenSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid push token', parsed.error.issues));
        }

        const settings = await registerExpoPushToken(
          request.userId!,
          parsed.data.token,
          parsed.data.platform,
        );
        return reply.status(200).send(ok(settings));
      },
    );

    authed.delete(
      '/notifications/push-token',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Remove a registered Expo push token',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const parsed = deletePushTokenSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid push token', parsed.error.issues));
        }

        const settings = await removeExpoPushToken(
          request.userId!,
          parsed.data.token,
        );
        return reply.status(200).send(ok(settings));
      },
    );

    authed.post(
      '/notifications/test',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Send a test notification to the authenticated user',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const result = await createAndSendNotificationWithReport({
          userId: request.userId!,
          type: 'coach_tip',
          title: 'Bruno AI Notifications Ready',
          body: 'Workout reminders, PR milestones, and diet plan updates will appear right here.',
          data: { screen: 'ai' },
          bypassCategoryCheck: true,
        });
        return reply.status(201).send(ok(result));
      },
    );

    authed.post(
      '/notifications/send',
      {
        schema: {
          tags: ['Notifications'],
          summary: 'Send a custom notification & Expo push to the authenticated user',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const parsed = sendCustomSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid notification payload', parsed.error.issues));
        }

        const result = await createAndSendNotificationWithReport({
          userId: request.userId!,
          type: parsed.data.type,
          title: parsed.data.title,
          body: parsed.data.body,
          data: { screen: parsed.data.screen },
          bypassCategoryCheck: true,
        });
        return reply.status(201).send(ok(result));
      },
    );

    authed.post(
      '/notifications/broadcast',
      {
        preHandler: [broadcastGuard],
        schema: {
          tags: ['Notifications'],
          summary: 'Admin broadcast notification to all active users & devices',
          security: [{ bearerAuth: [] }],
        },
      },
      async (request, reply) => {
        const parsed = sendCustomSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send(fail('VALIDATION_ERROR', 'Invalid broadcast payload', parsed.error.issues));
        }

        const result = await broadcastNotification({
          type: parsed.data.type,
          title: parsed.data.title,
          body: parsed.data.body,
          data: { screen: parsed.data.screen },
        });
        return reply.status(201).send(ok(result));
      },
    );
  });
}
