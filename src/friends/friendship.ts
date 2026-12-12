import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { displayNameOf } from '../profile/displayName.js';
import { FriendError } from './errors.js';

// Bounds spam-adding and keeps the friends-list query cheap.
export const MAX_FRIENDS = 200;

export interface PendingFriendRequest {
  friendshipId: string;
  fromUserId: string;
  /** The requester's 10-digit public player number. */
  fromPublicId: string;
  /** The requester's display name. */
  fromName: string;
  createdAt: Date;
}

export interface FriendListEntry {
  friendshipId: string;
  userId: string;
  /** The friend's 10-digit public player number. */
  publicId: string;
  /** The friend's display name (what their own profile shows). */
  name: string;
  /** The friend's built-in avatar, when they picked one (see profile/avatarPresets.ts). */
  avatarPresetId: number | null;
  /** The friend's uploaded photo URL, when they uploaded one. */
  avatarUrl: string | null;
}

/** A friend request is blocked if the recipient has already muted or reported the sender - reuses the chat moderation data instead of a second block-list. */
async function isBlocked(prisma: PrismaClient, requesterId: string, recipientId: string): Promise<boolean> {
  const [muted, reported] = await Promise.all([
    prisma.mute.findUnique({ where: { muterId_mutedId: { muterId: recipientId, mutedId: requesterId } } }),
    prisma.report.findFirst({ where: { reporterId: recipientId, reportedId: requesterId } }),
  ]);
  return muted !== null || reported !== null;
}

/** Whether two users have an accepted friendship, in either direction - used to gate direct messages (see dm/direct.ts). */
export async function areFriends(prisma: PrismaClient, aId: string, bId: string): Promise<boolean> {
  const friendship = await prisma.friendship.findFirst({
    where: {
      status: 'accepted',
      OR: [
        { requesterId: aId, recipientId: bId },
        { requesterId: bId, recipientId: aId },
      ],
    },
  });
  return friendship !== null;
}

export type SendFriendRequestOutcome = 'request-sent' | 'auto-accepted';

/**
 * Sends a friend request. If the recipient already sent the caller a pending
 * request, this auto-accepts that one instead of creating a redundant
 * reverse row - both sides already wanted to be friends. The return value
 * tells the caller which happened, so it can push the right realtime event
 * (`friend:request` vs `friend:accepted`).
 */
export async function sendFriendRequest(
  prisma: PrismaClient,
  requesterId: string,
  recipientId: string,
): Promise<SendFriendRequestOutcome> {
  if (requesterId === recipientId) throw new FriendError('cannot-friend-self');
  if (await isBlocked(prisma, requesterId, recipientId)) throw new FriendError('request-blocked');

  const existing = await prisma.friendship.findUnique({
    where: { requesterId_recipientId: { requesterId, recipientId } },
  });
  if (existing?.status === 'pending') throw new FriendError('request-already-exists');
  if (existing?.status === 'accepted') throw new FriendError('already-friends');

  const reverse = await prisma.friendship.findUnique({
    where: { requesterId_recipientId: { requesterId: recipientId, recipientId: requesterId } },
  });
  if (reverse?.status === 'accepted') throw new FriendError('already-friends');
  if (reverse?.status === 'pending') {
    await prisma.friendship.update({ where: { id: reverse.id }, data: { status: 'accepted', respondedAt: new Date() } });
    return 'auto-accepted';
  }

  const friendCount = await prisma.friendship.count({
    where: { status: 'accepted', OR: [{ requesterId }, { recipientId: requesterId }] },
  });
  if (friendCount >= MAX_FRIENDS) throw new FriendError('friend-limit-reached');

  if (existing?.status === 'rejected') {
    await prisma.friendship.update({ where: { id: existing.id }, data: { status: 'pending', respondedAt: null } });
    return 'request-sent';
  }

  try {
    await prisma.friendship.create({ data: { requesterId, recipientId, status: 'pending' } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new FriendError('request-already-exists');
    }
    throw err;
  }
  return 'request-sent';
}

export async function listIncomingRequests(prisma: PrismaClient, userId: string): Promise<PendingFriendRequest[]> {
  const requests = await prisma.friendship.findMany({
    where: { recipientId: userId, status: 'pending' },
    include: { requester: true },
    orderBy: { createdAt: 'desc' },
  });

  return requests.map((r) => ({
    friendshipId: r.id,
    fromUserId: r.requesterId,
    fromPublicId: r.requester.publicId,
    fromName: displayNameOf(r.requester),
    createdAt: r.createdAt,
  }));
}

/** Returns the other side's user id, so the caller can push a realtime `friend:accepted` notification to them. */
export async function respondToFriendRequest(
  prisma: PrismaClient,
  recipientId: string,
  friendshipId: string,
  accept: boolean,
): Promise<{ requesterId: string }> {
  const friendship = await prisma.friendship.findUnique({ where: { id: friendshipId } });
  if (!friendship || friendship.recipientId !== recipientId) throw new FriendError('request-not-found');
  if (friendship.status !== 'pending') throw new FriendError('request-not-pending');

  await prisma.friendship.update({
    where: { id: friendshipId },
    data: { status: accept ? 'accepted' : 'rejected', respondedAt: new Date() },
  });

  return { requesterId: friendship.requesterId };
}

export async function removeFriend(prisma: PrismaClient, userId: string, friendshipId: string): Promise<void> {
  const friendship = await prisma.friendship.findUnique({ where: { id: friendshipId } });
  if (!friendship || (friendship.requesterId !== userId && friendship.recipientId !== userId)) {
    throw new FriendError('request-not-found');
  }

  await prisma.friendship.delete({ where: { id: friendshipId } });
}

export async function listFriends(prisma: PrismaClient, userId: string): Promise<FriendListEntry[]> {
  const friendships = await prisma.friendship.findMany({
    where: { status: 'accepted', OR: [{ requesterId: userId }, { recipientId: userId }] },
    include: { requester: true, recipient: true },
  });

  return friendships.map((f) => {
    const other = f.requesterId === userId ? f.recipient : f.requester;
    return {
      friendshipId: f.id,
      userId: other.id,
      publicId: other.publicId,
      name: displayNameOf(other),
      avatarPresetId: other.avatarPresetId,
      avatarUrl: other.avatarUrl,
    };
  });
}
