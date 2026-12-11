import { cert, getApp, getApps, initializeApp, type ServiceAccount } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { env } from '../../config/env.js';

let cachedInitAttempted = false;
let fcmReady = false;
let initError: string | null = null;

function parseServiceAccount(rawJson: string): ServiceAccount {
  const parsed = JSON.parse(rawJson) as ServiceAccount & {
    private_key?: string;
    project_id?: string;
    client_email?: string;
  };
  if (typeof parsed.private_key === 'string') {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }
  return parsed;
}

function ensureFirebaseApp(): boolean {
  if (cachedInitAttempted) {
    return fcmReady;
  }
  cachedInitAttempted = true;

  const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!rawJson) {
    initError = 'FIREBASE_SERVICE_ACCOUNT_JSON not configured';
    fcmReady = false;
    return false;
  }

  try {
    if (getApps().length === 0) {
      const account = parseServiceAccount(rawJson);
      initializeApp({
        credential: cert(account),
      });
    }
    fcmReady = true;
    initError = null;
    return true;
  } catch (err) {
    initError = err instanceof Error ? err.message : 'Invalid Firebase service account JSON';
    fcmReady = false;
    console.warn('[FCM] Initialization failed:', initError);
    return false;
  }
}

export function isFcmConfigured(): boolean {
  return ensureFirebaseApp();
}

export function getFcmStatusReason(): string | null {
  ensureFirebaseApp();
  return initError;
}

export function isExpoPushToken(token: string): boolean {
  return token.startsWith('ExponentPushToken[') || token.startsWith('ExpoPushToken[');
}

function toStringRecord(data?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!data) return out;
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}

export interface FcmMulticastResult {
  sent: boolean;
  deliveredCount: number;
  invalidTokens: string[];
  errorReason: string | null;
}

export async function sendFcmMulticast(
  tokens: string[],
  payload: {
    title: string;
    body: string;
    data?: Record<string, unknown>;
  },
): Promise<FcmMulticastResult> {
  if (tokens.length === 0) {
    return { sent: false, deliveredCount: 0, invalidTokens: [], errorReason: 'no_fcm_tokens' };
  }

  if (!ensureFirebaseApp()) {
    return {
      sent: false,
      deliveredCount: 0,
      invalidTokens: [],
      errorReason: initError || 'fcm_not_configured',
    };
  }

  try {
    const messaging = getMessaging(getApp());
    const res = await messaging.sendEachForMulticast({
      tokens,
      notification: {
        title: payload.title,
        body: payload.body,
      },
      data: toStringRecord(payload.data),
      android: {
        priority: 'high',
        notification: {
          title: payload.title,
          body: payload.body,
          channelId: 'bruno-default',
          sound: 'default',
          defaultSound: true,
        },
      },
      apns: {
        headers: {
          'apns-priority': '10',
        },
        payload: {
          aps: {
            sound: 'default',
          },
        },
      },
    });

    const invalidTokens: string[] = [];
    const errors: string[] = [];

    res.responses.forEach((resp, idx) => {
      if (resp.success) return;
      const code = resp.error?.code || 'fcm_send_error';
      errors.push(code);
      if (
        code === 'messaging/registration-token-not-registered' ||
        code === 'messaging/invalid-registration-token'
      ) {
        if (tokens[idx]) invalidTokens.push(tokens[idx]);
      }
    });

    return {
      sent: res.successCount > 0,
      deliveredCount: res.successCount,
      invalidTokens,
      errorReason: res.successCount > 0 ? null : errors[0] || 'fcm_send_failed',
    };
  } catch (err) {
    return {
      sent: false,
      deliveredCount: 0,
      invalidTokens: [],
      errorReason: err instanceof Error ? err.message : 'fcm_network_error',
    };
  }
}
