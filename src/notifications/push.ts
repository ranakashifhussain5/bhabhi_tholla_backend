import { cert, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import type { PrismaClient } from '../generated/prisma/client.js';
import { displayNameOf } from '../profile/displayName.js';

export interface FirebaseCredentials {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

let initialized: FirebaseCredentials | null = null;

/**
 * Push is best-effort and optional - a deployment with no Firebase
 * credentials configured just never delivers a push (identical to a user
 * with no registered token). Call this once at startup; every send checks
 * `isConfigured()` first rather than throwing when it's unset.
 */
export function initPush(credentials: FirebaseCredentials | null): void {
  initialized = credentials;
  if (credentials) {
    initializeApp({
      credential: cert({
        projectId: credentials.projectId,
        clientEmail: credentials.clientEmail,
        // .env stores literal "\n" inside the quoted value; translate it
        // back to real newlines, which is what the PEM key needs.
        privateKey: credentials.privateKey.replace(/\\n/g, '\n'),
      }),
    });
  }
}

export function isConfigured(): boolean {
  return initialized !== null;
}

/** The client's Android notification channel (firebase_push_gateway.dart). */
export const ANDROID_CHANNEL_ID = 'friends';

export interface PushNotification {
  title: string;
  body: string;
}

/**
 * Sends a push. With no `notification`, this is data-only - no visible
 * banner is composed here; the client's background handler decides, which
 * won't run if the app has been force-stopped/killed.
 *
 * Passing `notification` has FCM/the OS compose and show the banner itself
 * at the system level, with no app code involved - the only way to reach a
 * fully closed app reliably. Every user-facing event (friend:request,
 * friend:accepted, friend:invite, dm:message) passes one.
 */
export async function sendPush(
  token: string,
  event: string,
  payload: unknown,
  notification?: PushNotification,
): Promise<void> {
  if (!isConfigured()) return;

  await getMessaging().send({
    token,
    data: { event, payload: JSON.stringify(payload) },
    ...(notification ? { notification } : {}),
    // High priority so a closed/dozing Android app is woken right away,
    // on the app's high-importance channel (created by the client).
    android: {
      priority: 'high',
      ...(notification ? { notification: { channelId: ANDROID_CHANNEL_ID, sound: 'default' } } : {}),
    },
    apns: {
      headers: { 'apns-priority': notification ? '10' : '5' },
      payload: { aps: notification ? { sound: 'default' } : { contentAvailable: true } },
    },
  });
}

/** A user's name for a notification line: their display name (else their auto name), else a neutral fallback. Never throws. */
export async function notificationNameOf(prisma: PrismaClient, userId: string): Promise<string> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, publicId: true } });
    return user ? displayNameOf(user) : 'A friend';
  } catch {
    return 'A friend';
  }
}

/** Looks up the user's registered device token and pushes to it - a no-op if they never registered one, or push isn't configured. */
export async function sendPushToUser(
  prisma: PrismaClient,
  userId: string,
  event: string,
  payload: unknown,
  notification?: PushNotification,
): Promise<void> {
  if (!isConfigured()) return;

  // Callers fire-and-forget (`void sendPushToUser(...)`), so this must
  // never reject: an expired token or FCM outage would otherwise be an
  // unhandled rejection, which takes the whole Node process down.
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { fcmToken: true } });
    if (!user?.fcmToken) return;
    await sendPush(user.fcmToken, event, payload, notification);
  } catch (err) {
    console.warn(`[push] ${event} to ${userId} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
