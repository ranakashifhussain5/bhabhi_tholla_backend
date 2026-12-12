import { defaultProfanityFilter } from '../chat/index.js';
import type { ProfanityFilter } from '../chat/index.js';
import { areFriends } from '../friends/index.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { displayNameOf } from '../profile/displayName.js';
import { DmError } from './errors.js';

export const MAX_MESSAGE_LENGTH = 2000;
export const MESSAGE_PAGE_SIZE = 50;

export interface MessageEntry {
  id: string;
  senderId: string;
  recipientId: string;
  text: string;
  sentAt: Date;
  readAt: Date | null;
}

export interface ConversationSummary {
  friendshipId: string;
  userId: string;
  /** The friend's 10-digit public player number. */
  publicId: string;
  /** The friend's display name. */
  name: string;
  lastMessage: { text: string; sentAt: Date; fromMe: boolean } | null;
  unreadCount: number;
}

/**
 * Sends a direct message. Only accepted friends can message each other -
 * unlike in-match chat (src/chat/), this isn't scoped to a live room, so
 * the friendship check is the only access control. Still runs the same
 * profanity filter as in-match chat, since free text is free text either
 * way.
 */
export async function sendMessage(
  prisma: PrismaClient,
  senderId: string,
  recipientId: string,
  text: string,
  filter: ProfanityFilter = defaultProfanityFilter,
): Promise<MessageEntry> {
  if (senderId === recipientId) throw new DmError('cannot-message-self');

  const trimmed = text.trim();
  if (trimmed.length === 0) throw new DmError('empty-message');
  if (trimmed.length > MAX_MESSAGE_LENGTH) throw new DmError('message-too-long');
  if (filter.containsProfanity(trimmed)) throw new DmError('profanity-blocked');

  if (!(await areFriends(prisma, senderId, recipientId))) throw new DmError('not-friends');

  const message = await prisma.message.create({ data: { senderId, recipientId, text: trimmed } });
  return message;
}

/**
 * A pair's conversation, oldest first (the client appends new messages at
 * the bottom). `before` pages backwards through history - omit it for the
 * most recent page.
 */
export async function listMessages(
  prisma: PrismaClient,
  userId: string,
  otherUserId: string,
  before?: Date,
): Promise<MessageEntry[]> {
  if (!(await areFriends(prisma, userId, otherUserId))) throw new DmError('not-friends');

  const messages = await prisma.message.findMany({
    where: {
      OR: [
        { senderId: userId, recipientId: otherUserId },
        { senderId: otherUserId, recipientId: userId },
      ],
      ...(before ? { sentAt: { lt: before } } : {}),
    },
    orderBy: { sentAt: 'desc' },
    take: MESSAGE_PAGE_SIZE,
  });

  return messages.reverse();
}

/** Marks every unread message from `otherUserId` as seen. Returns how many changed, so the route can skip the realtime `dm:read` notify when nothing did. */
export async function markAsRead(prisma: PrismaClient, userId: string, otherUserId: string): Promise<number> {
  const result = await prisma.message.updateMany({
    where: { senderId: otherUserId, recipientId: userId, readAt: null },
    data: { readAt: new Date() },
  });
  return result.count;
}

/**
 * The chat list: every accepted friend (even ones never messaged yet, so a
 * brand-new friend still shows up), each with its last message and unread
 * count, sorted by most recent activity. The last-message lookup is a raw
 * query - picking "whichever of the two columns isn't me" as the group key,
 * then the latest row per key, is awkward to express as a single Prisma
 * query but is exactly what Postgres's DISTINCT ON does in one pass.
 */
export async function listConversations(prisma: PrismaClient, userId: string): Promise<ConversationSummary[]> {
  const friends = await prisma.friendship.findMany({
    where: { status: 'accepted', OR: [{ requesterId: userId }, { recipientId: userId }] },
    include: { requester: true, recipient: true },
  });
  if (friends.length === 0) return [];

  const [lastMessages, unreadCounts] = await Promise.all([
    prisma.$queryRaw<{ otherId: string; text: string; sentAt: Date; senderId: string }[]>(Prisma.sql`
      SELECT DISTINCT ON (other_id) other_id AS "otherId", text, "sentAt", "senderId"
      FROM (
        SELECT
          CASE WHEN "senderId" = ${userId} THEN "recipientId" ELSE "senderId" END AS other_id,
          text, "sentAt", "senderId"
        FROM "Message"
        WHERE "senderId" = ${userId} OR "recipientId" = ${userId}
      ) sub
      ORDER BY other_id, "sentAt" DESC
    `),
    prisma.$queryRaw<{ senderId: string; count: bigint }[]>(Prisma.sql`
      SELECT "senderId", COUNT(*) AS count
      FROM "Message"
      WHERE "recipientId" = ${userId} AND "readAt" IS NULL
      GROUP BY "senderId"
    `),
  ]);

  const lastByOther = new Map(lastMessages.map((m) => [m.otherId, m]));
  const unreadByOther = new Map(unreadCounts.map((u) => [u.senderId, Number(u.count)]));

  const conversations = friends.map((f) => {
    const other = f.requesterId === userId ? f.recipient : f.requester;
    const last = lastByOther.get(other.id);
    return {
      friendshipId: f.id,
      userId: other.id,
      publicId: other.publicId,
      name: displayNameOf(other),
      lastMessage: last ? { text: last.text, sentAt: last.sentAt, fromMe: last.senderId === userId } : null,
      unreadCount: unreadByOther.get(other.id) ?? 0,
    };
  });

  conversations.sort((a, b) => {
    if (!a.lastMessage && !b.lastMessage) return 0;
    if (!a.lastMessage) return 1;
    if (!b.lastMessage) return -1;
    return b.lastMessage.sentAt.getTime() - a.lastMessage.sentAt.getTime();
  });
  return conversations;
}
