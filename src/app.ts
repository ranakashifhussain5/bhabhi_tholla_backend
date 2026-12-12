import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AuthError,
  createGuestSession,
  linkEmailPassword,
  loginWithEmailPassword,
  refreshSession,
  signupWithEmailPassword,
  verifyToken,
} from './auth/index.js';
import type { JwtSecrets } from './auth/index.js';
import { listPointsHistory } from './db/pointsHistory.js';
import { tierForPoints } from './db/rank.js';
import { DmError, listConversations, listMessages, markAsRead, sendMessage } from './dm/index.js';
import type { PrismaClient } from './generated/prisma/client.js';
import {
  FriendError,
  listFriends,
  listIncomingRequests,
  removeFriend,
  respondToFriendRequest,
  searchUsersByUsername,
  sendFriendRequest,
  setUsername,
} from './friends/index.js';
import { changeEmail, MAX_AVATAR_BYTES, ProfileError, setAvatarPreset, setName, uploadAvatar } from './profile/index.js';
import { notificationNameOf } from './notifications/index.js';
import type { PresenceNotifier } from './realtime/presence.js';

export interface AppDeps {
  prisma: PrismaClient;
  jwtSecrets: JwtSecrets;
  /** Lets a REST route push a realtime event to a connected user - absent in tests/contexts with no live socket server (then it's a no-op). */
  presence?: PresenceNotifier;
}

// Capped at 72 (the common bcrypt-era convention) so an arbitrarily long
// input can't make scrypt do proportionally more work - a trivial DoS vector.
const emailPasswordSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(72),
});
const refreshBodySchema = z.object({ refreshToken: z.string().min(1) });
const usernameBodySchema = z.object({ username: z.string().min(1) });
const friendRequestBodySchema = z.object({ recipientUsername: z.string().min(1) });
const fcmTokenBodySchema = z.object({ token: z.string().min(1) });
const nameBodySchema = z.object({ name: z.string().min(1) });
const changeEmailBodySchema = z.object({ newEmail: z.string().email(), password: z.string().min(1) });
const avatarPresetBodySchema = z.object({ presetId: z.number().int() });
const dmMessageBodySchema = z.object({ text: z.string().min(1) });

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: true });
  const { prisma, jwtSecrets, presence } = deps;

  // Awaited deliberately: routes defined before this plugin's onRequest
  // hook actually finishes registering do not reliably get rate-limited,
  // even though app.ready() later reports success either way.
  await app.register(rateLimit, { max: 100, timeWindow: '1 minute' });
  await app.register(multipart, { limits: { fileSize: MAX_AVATAR_BYTES } });

  app.get('/health', () => {
    return { status: 'ok' };
  });

  // Guest creation and login are the endpoints most worth throttling harder:
  // unlimited guest creation lets someone spam accounts, and login is a
  // brute-force target.
  app.post('/auth/guest', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async () => {
    return createGuestSession(prisma, jwtSecrets);
  });

  // Same throttle as guest creation - this also mints a brand new account.
  app.post(
    '/auth/signup',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = emailPasswordSchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      try {
        return await signupWithEmailPassword(prisma, jwtSecrets, body.data.email, body.data.password);
      } catch (err) {
        if (err instanceof AuthError) return reply.code(409).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.post(
    '/auth/refresh',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = refreshBodySchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      try {
        return await refreshSession(prisma, body.data.refreshToken, jwtSecrets);
      } catch {
        return reply.code(401).send({ error: 'invalid-refresh-token' });
      }
    },
  );

  app.post(
    '/auth/link',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const body = emailPasswordSchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      try {
        const tokens = await linkEmailPassword(prisma, jwtSecrets, userId, body.data.email, body.data.password);
        return { ok: true, tokens };
      } catch (err) {
        if (err instanceof AuthError) return reply.code(409).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.post(
    '/auth/login',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = emailPasswordSchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      try {
        return await loginWithEmailPassword(prisma, jwtSecrets, body.data.email, body.data.password);
      } catch (err) {
        if (err instanceof AuthError) return reply.code(401).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.get('/me', async (request, reply) => {
    const userId = await requireUserId(request, jwtSecrets);
    if (!userId) return reply.code(401).send({ error: 'unauthorized' });

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return reply.code(401).send({ error: 'unauthorized' });

    return {
      userId: user.id,
      email: user.email,
      name: user.name,
      avatarPresetId: user.avatarPresetId,
      avatarUrl: user.avatarUrl,
      rankPoints: user.rankPoints,
      tier: tierForPoints(user.rankPoints),
    };
  });

  app.post(
    '/me/name',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const body = nameBodySchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      try {
        await setName(prisma, userId, body.data.name);
        return { ok: true };
      } catch (err) {
        if (err instanceof ProfileError) return reply.code(profileErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.post(
    '/me/email',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const body = changeEmailBodySchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      try {
        await changeEmail(prisma, userId, body.data.newEmail, body.data.password);
        return { ok: true };
      } catch (err) {
        if (err instanceof ProfileError) return reply.code(profileErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.post(
    '/me/avatar/preset',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const body = avatarPresetBodySchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      try {
        await setAvatarPreset(prisma, userId, body.data.presetId);
        return { ok: true };
      } catch (err) {
        if (err instanceof ProfileError) return reply.code(profileErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.post(
    '/me/avatar/upload',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const file = await request.file();
      if (!file) return reply.code(400).send({ error: 'invalid-request' });

      const buffer = await file.toBuffer();
      try {
        const avatarUrl = await uploadAvatar(prisma, userId, buffer, file.mimetype);
        return { ok: true, avatarUrl };
      } catch (err) {
        if (err instanceof ProfileError) return reply.code(profileErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.post(
    '/me/username',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const body = usernameBodySchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      try {
        await setUsername(prisma, userId, body.data.username);
        return { ok: true };
      } catch (err) {
        if (err instanceof FriendError) return reply.code(friendErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  // Registers (or re-registers, on Firebase's own token-refresh) the
  // device that should receive a push when this user has no live socket.
  app.post(
    '/me/fcm-token',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const body = fcmTokenBodySchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      await prisma.user.update({ where: { id: userId }, data: { fcmToken: body.data.token } });
      return { ok: true };
    },
  );

  app.get<{ Querystring: { before?: string } }>('/me/points-history', async (request, reply) => {
    const userId = await requireUserId(request, jwtSecrets);
    if (!userId) return reply.code(401).send({ error: 'unauthorized' });

    const beforeParam = request.query.before;
    const before = beforeParam ? new Date(beforeParam) : undefined;
    if (before && Number.isNaN(before.getTime())) return reply.code(400).send({ error: 'invalid-request' });

    return { matches: await listPointsHistory(prisma, userId, before) };
  });

  app.get<{ Querystring: { q?: string } }>(
    '/friends/search',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const query = request.query.q;
      if (!query) return reply.code(400).send({ error: 'invalid-request' });

      return { results: await searchUsersByUsername(prisma, query, userId) };
    },
  );

  app.post(
    '/friends/request',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const body = friendRequestBodySchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      const recipient = await prisma.user.findUnique({ where: { username: body.data.recipientUsername } });
      if (!recipient) return reply.code(404).send({ error: 'user-not-found' });

      try {
        const outcome = await sendFriendRequest(prisma, userId, recipient.id);
        if (outcome === 'auto-accepted') {
          // recipient.id already had a pending request out to userId, so this
          // call completed it from the other side - recipient.id is the
          // original requester, and byUserId is whoever just caused the
          // accept, matching the explicit-accept branch below.
          const name = await notificationNameOf(prisma, userId);
          presence?.notifyUser(recipient.id, 'friend:accepted', { byUserId: userId }, {
            title: 'Friend request accepted',
            body: name + ' is now your friend',
          });
        } else {
          const name = await notificationNameOf(prisma, userId);
          presence?.notifyUser(recipient.id, 'friend:request', { fromUserId: userId }, {
            title: 'New friend request',
            body: name + ' wants to be your friend',
          });
        }
        return { ok: true };
      } catch (err) {
        if (err instanceof FriendError) return reply.code(friendErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.get('/friends/requests', async (request, reply) => {
    const userId = await requireUserId(request, jwtSecrets);
    if (!userId) return reply.code(401).send({ error: 'unauthorized' });

    return { requests: await listIncomingRequests(prisma, userId) };
  });

  app.post<{ Params: { id: string } }>(
    '/friends/:id/accept',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      try {
        const { requesterId } = await respondToFriendRequest(prisma, userId, request.params.id, true);
        const name = await notificationNameOf(prisma, userId);
        presence?.notifyUser(requesterId, 'friend:accepted', { byUserId: userId }, {
          title: 'Friend request accepted',
          body: name + ' is now your friend',
        });
        return { ok: true };
      } catch (err) {
        if (err instanceof FriendError) return reply.code(friendErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/friends/:id/reject',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      try {
        await respondToFriendRequest(prisma, userId, request.params.id, false);
        return { ok: true };
      } catch (err) {
        if (err instanceof FriendError) return reply.code(friendErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/friends/:id',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      try {
        await removeFriend(prisma, userId, request.params.id);
        return { ok: true };
      } catch (err) {
        if (err instanceof FriendError) return reply.code(friendErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.get('/friends', async (request, reply) => {
    const userId = await requireUserId(request, jwtSecrets);
    if (!userId) return reply.code(401).send({ error: 'unauthorized' });

    return { friends: await listFriends(prisma, userId) };
  });

  // Listed before the parametric /dm/:userId routes below, same as
  // /friends/search vs /friends/:id/accept.
  app.get('/dm/conversations', async (request, reply) => {
    const userId = await requireUserId(request, jwtSecrets);
    if (!userId) return reply.code(401).send({ error: 'unauthorized' });

    return { conversations: await listConversations(prisma, userId) };
  });

  app.post<{ Params: { userId: string } }>(
    '/dm/:userId',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const body = dmMessageBodySchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid-request' });

      try {
        const message = await sendMessage(prisma, userId, request.params.userId, body.data.text);
        // A real `notification` - FCM/the OS shows it even if the
        // recipient's app is fully closed, titled with the sender's name.
        presence?.notifyUser(request.params.userId, 'dm:message', message, {
          title: await notificationNameOf(prisma, userId),
          body: truncateForNotification(message.text),
        });
        return { message };
      } catch (err) {
        if (err instanceof DmError) return reply.code(dmErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.get<{ Params: { userId: string }; Querystring: { before?: string } }>(
    '/dm/:userId',
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const beforeParam = request.query.before;
      const before = beforeParam ? new Date(beforeParam) : undefined;
      if (before && Number.isNaN(before.getTime())) return reply.code(400).send({ error: 'invalid-request' });

      try {
        const messages = await listMessages(prisma, userId, request.params.userId, before);
        return { messages };
      } catch (err) {
        if (err instanceof DmError) return reply.code(dmErrorStatusCode(err.reason)).send({ error: err.reason });
        throw err;
      }
    },
  );

  app.post<{ Params: { userId: string } }>(
    '/dm/:userId/read',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = await requireUserId(request, jwtSecrets);
      if (!userId) return reply.code(401).send({ error: 'unauthorized' });

      const changed = await markAsRead(prisma, userId, request.params.userId);
      if (changed > 0) presence?.notifyUser(request.params.userId, 'dm:read', { byUserId: userId });
      return { ok: true };
    },
  );

  return app;
}

async function requireUserId(request: FastifyRequest, jwtSecrets: JwtSecrets): Promise<string | null> {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;

  try {
    return await verifyToken(header.slice('Bearer '.length), jwtSecrets.accessSecret, 'access');
  } catch {
    return null;
  }
}

function profileErrorStatusCode(reason: string): number {
  switch (reason) {
    case 'user-not-found':
      return 401;
    case 'invalid-password':
      return 403;
    case 'avatar-upload-not-configured':
      return 503;
    case 'email-already-in-use':
      return 409;
    default:
      return 400;
  }
}

const NOTIFICATION_PREVIEW_LENGTH = 100;

function truncateForNotification(text: string): string {
  return text.length > NOTIFICATION_PREVIEW_LENGTH ? `${text.slice(0, NOTIFICATION_PREVIEW_LENGTH)}…` : text;
}

function dmErrorStatusCode(reason: string): number {
  switch (reason) {
    case 'not-friends':
      return 403;
    default:
      return 400;
  }
}

function friendErrorStatusCode(reason: string): number {
  switch (reason) {
    case 'user-not-found':
      return 401;
    case 'username-change-cooldown':
      return 429;
    case 'request-blocked':
      return 403;
    case 'request-not-found':
      return 404;
    case 'username-already-taken':
    case 'already-friends':
    case 'friend-limit-reached':
    case 'request-already-exists':
    case 'request-not-pending':
      return 409;
    default:
      return 400;
  }
}
