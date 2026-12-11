import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/connection.js';
import {
  dietPlans,
  notifications,
  notificationSettings,
  programs,
  routines,
  users,
  type ExpoPushTokenEntry,
  type NotificationType,
} from '../../db/schema.js';
import {
  isExpoPushToken,
  isFcmConfigured,
  sendFcmMulticast,
} from './fcm.js';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

export interface NotificationSettingsDTO {
  pushEnabled: boolean;
  workoutReminders: boolean;
  dietReminders: boolean;
  coachUpdates: boolean;
  reminderHour: number;
  reminderMinute: number;
  timezone: string;
  registeredDeviceCount: number;
  fcmConfigured: boolean;
  updatedAt: string;
}

export interface NotificationItemDTO {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  data: Record<string, unknown>;
  isRead: boolean;
  pushedAt: string | null;
  createdAt: string;
}

export interface PushDeliveryReport {
  attempted: boolean;
  registeredDeviceCount: number;
  sentCount: number;
  reason: string | null;
}

function toSettingsDTO(
  row: typeof notificationSettings.$inferSelect,
): NotificationSettingsDTO {
  const tokens = Array.isArray(row.expoPushTokensJson)
    ? row.expoPushTokensJson
    : [];
  return {
    pushEnabled: row.pushEnabled,
    workoutReminders: row.workoutReminders,
    dietReminders: row.dietReminders,
    coachUpdates: row.coachUpdates,
    reminderHour: row.reminderHour,
    reminderMinute: row.reminderMinute,
    timezone: row.timezone,
    registeredDeviceCount: tokens.length,
    fcmConfigured: isFcmConfigured(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toNotificationDTO(
  row: typeof notifications.$inferSelect,
): NotificationItemDTO {
  return {
    id: row.id,
    type: row.type as NotificationType,
    title: row.title,
    body: row.body,
    data: (row.dataJson || {}) as Record<string, unknown>,
    isRead: row.isRead,
    pushedAt: row.pushedAt ? row.pushedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function getOrCreateSettingsRow(
  userId: string,
): Promise<typeof notificationSettings.$inferSelect> {
  const [existing] = await db
    .select()
    .from(notificationSettings)
    .where(eq(notificationSettings.userId, userId))
    .limit(1);

  if (existing) {
    return existing;
  }

  const [inserted] = await db
    .insert(notificationSettings)
    .values({ userId })
    .onConflictDoNothing({ target: notificationSettings.userId })
    .returning();

  if (inserted) {
    return inserted;
  }

  const [fetched] = await db
    .select()
    .from(notificationSettings)
    .where(eq(notificationSettings.userId, userId))
    .limit(1);

  return fetched!;
}

export async function getNotificationPreferences(
  userId: string,
): Promise<NotificationSettingsDTO> {
  const row = await getOrCreateSettingsRow(userId);
  return toSettingsDTO(row);
}

export async function updateNotificationPreferences(
  userId: string,
  patch: Partial<{
    pushEnabled: boolean;
    workoutReminders: boolean;
    dietReminders: boolean;
    coachUpdates: boolean;
    reminderHour: number;
    reminderMinute: number;
    timezone: string;
  }>,
): Promise<NotificationSettingsDTO> {
  await getOrCreateSettingsRow(userId);

  const [updated] = await db
    .update(notificationSettings)
    .set({
      ...(typeof patch.pushEnabled === 'boolean'
        ? { pushEnabled: patch.pushEnabled }
        : {}),
      ...(typeof patch.workoutReminders === 'boolean'
        ? { workoutReminders: patch.workoutReminders }
        : {}),
      ...(typeof patch.dietReminders === 'boolean'
        ? { dietReminders: patch.dietReminders }
        : {}),
      ...(typeof patch.coachUpdates === 'boolean'
        ? { coachUpdates: patch.coachUpdates }
        : {}),
      ...(typeof patch.reminderHour === 'number'
        ? { reminderHour: patch.reminderHour }
        : {}),
      ...(typeof patch.reminderMinute === 'number'
        ? { reminderMinute: patch.reminderMinute }
        : {}),
      ...(typeof patch.timezone === 'string' && patch.timezone.trim()
        ? { timezone: patch.timezone.trim() }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(notificationSettings.userId, userId))
    .returning();

  return toSettingsDTO(updated!);
}

export async function registerExpoPushToken(
  userId: string,
  token: string,
  platform: string,
): Promise<NotificationSettingsDTO> {
  const row = await getOrCreateSettingsRow(userId);
  const existing = Array.isArray(row.expoPushTokensJson)
    ? row.expoPushTokensJson
    : [];
  const nowIso = new Date().toISOString();

  const filtered = existing.filter((entry) => entry.token !== token);
  const nextTokens: ExpoPushTokenEntry[] = [
    { token, platform, updatedAt: nowIso },
    ...filtered,
  ].slice(0, 5);

  const [updated] = await db
    .update(notificationSettings)
    .set({
      expoPushTokensJson: nextTokens,
      updatedAt: new Date(),
    })
    .where(eq(notificationSettings.userId, userId))
    .returning();

  return toSettingsDTO(updated!);
}

export async function removeExpoPushToken(
  userId: string,
  token: string,
): Promise<NotificationSettingsDTO> {
  const row = await getOrCreateSettingsRow(userId);
  const existing = Array.isArray(row.expoPushTokensJson)
    ? row.expoPushTokensJson
    : [];
  const nextTokens = existing.filter((entry) => entry.token !== token);

  const [updated] = await db
    .update(notificationSettings)
    .set({
      expoPushTokensJson: nextTokens,
      updatedAt: new Date(),
    })
    .where(eq(notificationSettings.userId, userId))
    .returning();

  return toSettingsDTO(updated!);
}

interface ExpoDispatchResult {
  sent: boolean;
  deliveredCount: number;
  errorReason: string | null;
}

async function dispatchExpoPush(
  userId: string,
  tokens: ExpoPushTokenEntry[],
  payload: {
    title: string;
    body: string;
    data?: Record<string, unknown>;
  },
): Promise<ExpoDispatchResult> {
  const allTokenStrings = tokens.map((t) => t.token).filter((t) => typeof t === 'string' && t.trim().length >= 20);
  const expoTokens = allTokenStrings.filter(isExpoPushToken);
  const fcmTokens = allTokenStrings.filter((t) => !isExpoPushToken(t));

  if (expoTokens.length === 0 && fcmTokens.length === 0) {
    return {
      sent: false,
      deliveredCount: 0,
      errorReason: 'no_valid_push_tokens',
    };
  }

  const invalidTokens = new Set<string>();
  const errors: string[] = [];
  let totalDelivered = 0;

  if (fcmTokens.length > 0) {
    const fcmRes = await sendFcmMulticast(fcmTokens, payload);
    totalDelivered += fcmRes.deliveredCount;
    fcmRes.invalidTokens.forEach((t) => invalidTokens.add(t));
    if (fcmRes.errorReason && fcmRes.deliveredCount === 0) {
      errors.push(fcmRes.errorReason);
    }
  }

  if (expoTokens.length > 0) {
    try {
      const messages = expoTokens.map((to) => ({
        to,
        sound: 'default',
        priority: 'high',
        title: payload.title,
        body: payload.body,
        data: payload.data ?? {},
        channelId: 'bruno-default',
      }));

      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Accept-encoding': 'gzip, deflate',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(messages),
        signal: AbortSignal.timeout(5000),
      });

      if (!res.ok) {
        errors.push(`expo_http_${res.status}`);
      } else {
        const json = (await res.json()) as {
          data?: Array<{
            status?: string;
            message?: string;
            details?: { error?: string };
          }>;
        };

        (json.data || []).forEach((ticket, idx) => {
          if (ticket?.status === 'ok') {
            totalDelivered += 1;
            return;
          }
          const errCode = ticket?.details?.error || ticket?.message || 'ticket_error';
          errors.push(errCode);
          if (errCode === 'DeviceNotRegistered' && expoTokens[idx]) {
            invalidTokens.add(expoTokens[idx]);
          }
        });
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'expo_network_error');
    }
  }

  if (invalidTokens.size > 0) {
    const remaining = tokens.filter((t) => !invalidTokens.has(t.token));
    await db
      .update(notificationSettings)
      .set({ expoPushTokensJson: remaining, updatedAt: new Date() })
      .where(eq(notificationSettings.userId, userId))
      .catch(() => {});
  }

  return {
    sent: totalDelivered > 0,
    deliveredCount: totalDelivered,
    errorReason: totalDelivered > 0 ? null : errors[0] || 'push_delivery_failed',
  };
}

function isCategoryEnabled(
  settings: typeof notificationSettings.$inferSelect,
  type: NotificationType,
): boolean {
  if (type === 'workout_reminder' || type === 'streak' || type === 'overload_pr') {
    return settings.workoutReminders;
  }
  if (type === 'diet_update') {
    return settings.dietReminders;
  }
  if (type === 'coach_tip') {
    return settings.coachUpdates;
  }
  return true;
}

export async function createAndSendNotificationWithReport(params: {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  bypassCategoryCheck?: boolean;
}): Promise<{
  notification: NotificationItemDTO | null;
  pushDelivery: PushDeliveryReport;
}> {
  try {
    const settings = await getOrCreateSettingsRow(params.userId);
    const tokens = Array.isArray(settings.expoPushTokensJson)
      ? settings.expoPushTokensJson
      : [];

    if (!params.bypassCategoryCheck && !isCategoryEnabled(settings, params.type)) {
      return {
        notification: null,
        pushDelivery: {
          attempted: false,
          registeredDeviceCount: tokens.length,
          sentCount: 0,
          reason: 'category_disabled',
        },
      };
    }

    let pushedAt: Date | null = null;
    const pushDelivery: PushDeliveryReport = {
      attempted: false,
      registeredDeviceCount: tokens.length,
      sentCount: 0,
      reason: null,
    };

    if (!settings.pushEnabled) {
      pushDelivery.reason = 'push_disabled';
    } else if (tokens.length === 0) {
      pushDelivery.reason = 'no_registered_devices';
    } else {
      pushDelivery.attempted = true;
      const dispatch = await dispatchExpoPush(params.userId, tokens, {
        title: params.title,
        body: params.body,
        data: params.data,
      });
      pushDelivery.sentCount = dispatch.deliveredCount;
      pushDelivery.reason = dispatch.errorReason;
      if (dispatch.sent) {
        pushedAt = new Date();
      }
    }

    const [created] = await db
      .insert(notifications)
      .values({
        userId: params.userId,
        type: params.type,
        title: params.title.slice(0, 120),
        body: params.body.slice(0, 500),
        dataJson: params.data ?? {},
        isRead: false,
        pushedAt,
      })
      .returning();

    return {
      notification: created ? toNotificationDTO(created) : null,
      pushDelivery,
    };
  } catch (err) {
    return {
      notification: null,
      pushDelivery: {
        attempted: false,
        registeredDeviceCount: 0,
        sentCount: 0,
        reason: err instanceof Error ? err.message : 'unexpected_error',
      },
    };
  }
}

export async function createAndSendNotification(params: {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  bypassCategoryCheck?: boolean;
}): Promise<NotificationItemDTO | null> {
  const res = await createAndSendNotificationWithReport(params);
  return res.notification;
}

export async function seedDailyReminderIfNeeded(userId: string): Promise<void> {
  try {
    const settings = await getOrCreateSettingsRow(userId);
    const cutoff = new Date(Date.now() - 20 * 60 * 60 * 1000);

    const [recent] = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, userId),
          gte(notifications.createdAt, cutoff),
        ),
      )
      .limit(1);

    if (recent) {
      return;
    }

    const [activeProgram] = await db
      .select({ id: programs.id })
      .from(programs)
      .where(and(eq(programs.userId, userId), eq(programs.isActive, true)))
      .limit(1);

    const [nextRoutine] = activeProgram
      ? await db
          .select({
            splitName: routines.splitName,
            estimatedDurationMin: routines.estimatedDurationMin,
          })
          .from(routines)
          .where(
            and(
              eq(routines.programId, activeProgram.id),
              eq(routines.isCompleted, false),
            ),
          )
          .limit(1)
      : [];

    const [diet] = await db
      .select({
        proteinTargetG: dietPlans.proteinTargetG,
        dietType: dietPlans.dietType,
      })
      .from(dietPlans)
      .where(eq(dietPlans.userId, userId))
      .limit(1);

    if (nextRoutine && settings.workoutReminders) {
      const nutritionNote = diet
        ? ` Fuel up with ${diet.proteinTargetG}g protein today.`
        : '';
      await createAndSendNotification({
        userId,
        type: 'workout_reminder',
        title: `Up Next: ${nextRoutine.splitName}`,
        body: `Your ~${nextRoutine.estimatedDurationMin} min training session is queued.${nutritionNote}`,
        data: { screen: 'today' },
      });
    } else if (settings.coachUpdates) {
      await createAndSendNotification({
        userId,
        type: 'coach_tip',
        title: 'Bruno AI Ready',
        body: diet
          ? `Recovery check: hit your ${diet.proteinTargetG}g protein target and ask Bruno AI if you want quick meal or exercise swaps.`
          : 'Ask Bruno AI anytime for exercise swaps, weight targets, or a fresh meal plan.',
        data: { screen: 'ai' },
      });
    }
  } catch {
    // Non-fatal smart seed
  }
}

export async function listUserNotifications(
  userId: string,
  options?: { limit?: number; unreadOnly?: boolean; seedIfEmpty?: boolean },
): Promise<{
  notifications: NotificationItemDTO[];
  unreadCount: number;
  settings: NotificationSettingsDTO;
}> {
  if (options?.seedIfEmpty !== false) {
    await seedDailyReminderIfNeeded(userId);
  }

  const limit = Math.min(50, Math.max(1, options?.limit ?? 25));
  const settings = await getOrCreateSettingsRow(userId);

  const whereClause = options?.unreadOnly
    ? and(eq(notifications.userId, userId), eq(notifications.isRead, false))
    : eq(notifications.userId, userId);

  const [rows, countRows] = await Promise.all([
    db
      .select()
      .from(notifications)
      .where(whereClause)
      .orderBy(desc(notifications.createdAt))
      .limit(limit),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(notifications)
      .where(
        and(eq(notifications.userId, userId), eq(notifications.isRead, false)),
      ),
  ]);

  return {
    notifications: rows.map(toNotificationDTO),
    unreadCount: countRows[0]?.count ?? 0,
    settings: toSettingsDTO(settings),
  };
}

export async function getUnreadNotificationCount(
  userId: string,
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(notifications)
    .where(
      and(eq(notifications.userId, userId), eq(notifications.isRead, false)),
    );
  return row?.count ?? 0;
}

export async function markNotificationsRead(
  userId: string,
  options: { notificationId?: string; all?: boolean },
): Promise<{ unreadCount: number; updatedCount: number }> {
  let updatedCount = 0;

  if (options.all) {
    const res = await db
      .update(notifications)
      .set({ isRead: true })
      .where(
        and(eq(notifications.userId, userId), eq(notifications.isRead, false)),
      )
      .returning({ id: notifications.id });
    updatedCount = res.length;
  } else if (options.notificationId) {
    const res = await db
      .update(notifications)
      .set({ isRead: true })
      .where(
        and(
          eq(notifications.id, options.notificationId),
          eq(notifications.userId, userId),
        ),
      )
      .returning({ id: notifications.id });
    updatedCount = res.length;
  }

  const unreadCount = await getUnreadNotificationCount(userId);
  return { unreadCount, updatedCount };
}

export async function deleteUserNotifications(
  userId: string,
  options: { notificationId?: string; scope?: 'read' | 'all' },
): Promise<{ deletedCount: number; unreadCount: number }> {
  let deletedCount = 0;

  if (options.notificationId) {
    const res = await db
      .delete(notifications)
      .where(
        and(
          eq(notifications.id, options.notificationId),
          eq(notifications.userId, userId),
        ),
      )
      .returning({ id: notifications.id });
    deletedCount = res.length;
  } else if (options.scope === 'read') {
    const res = await db
      .delete(notifications)
      .where(
        and(eq(notifications.userId, userId), eq(notifications.isRead, true)),
      )
      .returning({ id: notifications.id });
    deletedCount = res.length;
  } else {
    const res = await db
      .delete(notifications)
      .where(eq(notifications.userId, userId))
      .returning({ id: notifications.id });
    deletedCount = res.length;
  }

  const unreadCount = await getUnreadNotificationCount(userId);
  return { deletedCount, unreadCount };
}

function getLocalHourForTimezone(timezone: string): number {
  try {
    const hourStr = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      hour12: false,
      timeZone: timezone || 'UTC',
    }).format(new Date());
    const parsed = parseInt(hourStr, 10);
    return Number.isFinite(parsed) ? parsed % 24 : new Date().getUTCHours();
  } catch {
    return new Date().getUTCHours();
  }
}

export async function dispatchScheduledDailyReminders(): Promise<{
  checkedUsers: number;
  sentCount: number;
}> {
  const candidates = await db
    .select()
    .from(notificationSettings)
    .where(eq(notificationSettings.workoutReminders, true))
    .limit(200);

  let sentCount = 0;
  const cutoff = new Date(Date.now() - 20 * 60 * 60 * 1000);

  for (const row of candidates) {
    const localHour = getLocalHourForTimezone(row.timezone);
    if (localHour !== row.reminderHour) {
      continue;
    }

    const [recent] = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, row.userId),
          gte(notifications.createdAt, cutoff),
        ),
      )
      .limit(1);

    if (recent) {
      continue;
    }

    await seedDailyReminderIfNeeded(row.userId);
    sentCount += 1;
  }

  return { checkedUsers: candidates.length, sentCount };
}

export async function broadcastNotification(params: {
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}): Promise<{
  targetedUsers: number;
  sentCount: number;
  registeredDevices: number;
  pushedDevices: number;
  fcmConfigured: boolean;
}> {
  const activeUsers = await db
    .select({ id: users.id })
    .from(users)
    .where(isNull(users.deletedAt))
    .limit(5000);

  let sentCount = 0;
  let registeredDevices = 0;
  let pushedDevices = 0;

  for (const u of activeUsers) {
    const res = await createAndSendNotificationWithReport({
      userId: u.id,
      type: params.type,
      title: params.title,
      body: params.body,
      data: params.data,
      bypassCategoryCheck: true,
    });
    if (res.notification) sentCount += 1;
    registeredDevices += res.pushDelivery.registeredDeviceCount;
    pushedDevices += res.pushDelivery.sentCount;
  }

  return {
    targetedUsers: activeUsers.length,
    sentCount,
    registeredDevices,
    pushedDevices,
    fcmConfigured: isFcmConfigured(),
  };
}
