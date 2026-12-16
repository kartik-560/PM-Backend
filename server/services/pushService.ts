import webpush from 'web-push';
import { prisma } from '../../lib/prisma.js';

let configuredVapidKey = '';
let vapidEnabled = false;
let warnedMissingVapid = false;

function ensureVapidConfigured(): { enabled: boolean; publicKey: string | null } {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim() || '';
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim() || '';
  const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:notifications@example.com';

  if (!publicKey || !privateKey || publicKey.includes('placeholder') || privateKey.includes('placeholder')) {
    if (!warnedMissingVapid) {
      warnedMissingVapid = true;
      console.warn('[Push] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not configured — Web Push notifications disabled.');
    }
    vapidEnabled = false;
    configuredVapidKey = '';
    return { enabled: false, publicKey: null };
  }

  if (!vapidEnabled || configuredVapidKey !== publicKey) {
    try {
      webpush.setVapidDetails(subject, publicKey, privateKey);
      vapidEnabled = true;
      configuredVapidKey = publicKey;
    } catch (err) {
      console.warn('[Push] Invalid VAPID configuration — Web Push disabled:', err);
      vapidEnabled = false;
      configuredVapidKey = '';
      return { enabled: false, publicKey: null };
    }
  }

  return { enabled: true, publicKey };
}

export function isPushEnabled(): boolean {
  return ensureVapidConfigured().enabled;
}

export function getVapidPublicKey(): string | null {
  return ensureVapidConfigured().publicKey;
}

export interface SendPushParams {
  companyId: number;
  userId: string;
  title: string;
  body: string;
  url?: string;
  tag?: string;
  ttlSeconds?: number;
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
  data?: Record<string, unknown>;
}

export async function sendPushToUser(
  params: SendPushParams
): Promise<{ sent: number; removed: number }> {
  if (!ensureVapidConfigured().enabled) {
    return { sent: 0, removed: 0 };
  }

  try {
    const subscriptions = await prisma.pushSubscription.findMany({
      where: {
        companyId: params.companyId,
        userId: params.userId,
      },
      select: {
        id: true,
        endpoint: true,
        p256dh: true,
        auth: true,
      },
    });

    if (subscriptions.length === 0) {
      return { sent: 0, removed: 0 };
    }

    const payload = JSON.stringify({
      title: params.title,
      body: params.body,
      url: params.url || '/dashboard',
      tag: params.tag || 'workspace-notification',
      ...(params.data || {}),
    });

    let sent = 0;
    let removed = 0;

    await Promise.allSettled(
      subscriptions.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: {
                p256dh: sub.p256dh,
                auth: sub.auth,
              },
            },
            payload,
            {
              TTL: params.ttlSeconds ?? 86400,
              ...(params.urgency ? { urgency: params.urgency } : {}),
            }
          );
          sent += 1;
        } catch (err: any) {
          const statusCode = err?.statusCode;
          if (statusCode === 404 || statusCode === 410) {
            await prisma.pushSubscription
              .deleteMany({
                where: {
                  id: sub.id,
                  companyId: params.companyId,
                  userId: params.userId,
                },
              })
              .catch(() => {});
            removed += 1;
          } else {
            console.error('[Push] Delivery failed for subscription:', sub.id, statusCode || err?.message);
          }
        }
      })
    );

    return { sent, removed };
  } catch (error) {
    console.error('[Push] Failed to query or send push notifications:', error);
    return { sent: 0, removed: 0 };
  }
}

export async function removeUserPushSubscriptions(params: {
  companyId: number;
  userId: string;
  endpoint?: string;
}): Promise<number> {
  try {
    const result = await prisma.pushSubscription.deleteMany({
      where: {
        companyId: params.companyId,
        userId: params.userId,
        ...(params.endpoint ? { endpoint: params.endpoint } : {}),
      },
    });
    return result.count;
  } catch (error) {
    console.error('[Push] Failed to remove user push subscriptions:', error);
    return 0;
  }
}

export async function removeCompanyPushSubscriptions(companyId: number): Promise<number> {
  try {
    const result = await prisma.pushSubscription.deleteMany({
      where: { companyId },
    });
    return result.count;
  } catch (error) {
    console.error('[Push] Failed to remove company push subscriptions:', error);
    return 0;
  }
}
