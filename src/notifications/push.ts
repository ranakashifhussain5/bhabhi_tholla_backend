import { cert, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import type { PrismaClient } from '../generated/prisma/client.js';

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

export interface PushNotification {
  title: string;
  body: string;
}

/**
 * Sends a push. With no `notification`, this is data-only - no visible
 * banner is composed here, the client decides how to present
 * `event`/`payload` (friend:request/accepted/invite's behavior: delivery
 * depends on the client's own background handler running, which it won't
 * if the app has been force-stopped/killed).
 *
 * Passing `notification` has FCM/the OS compose and show the banner itself
 * at the system level, with no app code involved - the only way to reach a
 * fully closed app reliably (used for dm:message; see the direct-messages
 * plan's decision log).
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
  });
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

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { fcmToken: true } });
  if (!user?.fcmToken) return;

  await sendPush(user.fcmToken, event, payload, notification);
}
