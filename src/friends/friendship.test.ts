import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { FriendError } from './errors.js';
import {
  listFriends,
  listIncomingRequests,
  MAX_FRIENDS,
  removeFriend,
  respondToFriendRequest,
  sendFriendRequest,
} from './friendship.js';

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function makeUser(): Promise<string> {
  const user = await prisma.user.create({ data: {} });
  return user.id;
}

describe('sendFriendRequest', () => {
  it('creates a pending request', async () => {
    const alice = await makeUser();
    const bob = await makeUser();

    await sendFriendRequest(prisma, alice, bob);

    const requests = await listIncomingRequests(prisma, bob);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.fromUserId).toBe(alice);
  });

  it('refuses a player friending themselves', async () => {
    const alice = await makeUser();
    await expect(sendFriendRequest(prisma, alice, alice)).rejects.toThrow(FriendError);
  });

  it('refuses a duplicate pending request in the same direction', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await sendFriendRequest(prisma, alice, bob);

    await expect(sendFriendRequest(prisma, alice, bob)).rejects.toThrow(FriendError);
  });

  it('blocks a request from someone the recipient has muted', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await prisma.mute.create({ data: { muterId: bob, mutedId: alice } });

    await expect(sendFriendRequest(prisma, alice, bob)).rejects.toThrow(FriendError);
  });

  it('blocks a request from someone the recipient has reported', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await prisma.report.create({ data: { reporterId: bob, reportedId: alice, roomId: 'room-1', message: 'spam' } });

    await expect(sendFriendRequest(prisma, alice, bob)).rejects.toThrow(FriendError);
  });

  it('auto-accepts when the recipient already sent the caller a pending request', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await sendFriendRequest(prisma, bob, alice);

    await sendFriendRequest(prisma, alice, bob);

    expect(await listFriends(prisma, alice)).toHaveLength(1);
    expect(await listIncomingRequests(prisma, alice)).toHaveLength(0);
  });

  it('refuses a request between users who are already friends', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await sendFriendRequest(prisma, alice, bob);
    const [request] = await listIncomingRequests(prisma, bob);
    await respondToFriendRequest(prisma, bob, request!.friendshipId, true);

    await expect(sendFriendRequest(prisma, bob, alice)).rejects.toThrow(FriendError);
  });

  it('allows re-requesting after a rejection', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await sendFriendRequest(prisma, alice, bob);
    const [request] = await listIncomingRequests(prisma, bob);
    await respondToFriendRequest(prisma, bob, request!.friendshipId, false);

    await sendFriendRequest(prisma, alice, bob);

    expect(await listIncomingRequests(prisma, bob)).toHaveLength(1);
  });

  it('refuses once the sender has reached the friend cap', async () => {
    const alice = await makeUser();
    const friendIds = Array.from({ length: MAX_FRIENDS }, () => randomUUID());
    await prisma.user.createMany({ data: friendIds.map((id) => ({ id })) });
    await prisma.friendship.createMany({
      data: friendIds.map((id) => ({ requesterId: alice, recipientId: id, status: 'accepted' })),
    });

    const oneMore = await makeUser();
    await expect(sendFriendRequest(prisma, alice, oneMore)).rejects.toThrow(FriendError);
  });
});

describe('respondToFriendRequest', () => {
  it('accepting makes both users appear in each other\'s friends list', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await sendFriendRequest(prisma, alice, bob);
    const [request] = await listIncomingRequests(prisma, bob);

    await respondToFriendRequest(prisma, bob, request!.friendshipId, true);

    expect((await listFriends(prisma, alice)).map((f) => f.userId)).toEqual([bob]);
    expect((await listFriends(prisma, bob)).map((f) => f.userId)).toEqual([alice]);
  });

  it('lists each friend with their avatar (preset or uploaded photo)', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await prisma.user.update({ where: { id: alice }, data: { avatarPresetId: 3, name: 'Alice A' } });
    await prisma.user.update({ where: { id: bob }, data: { avatarUrl: 'https://example.com/bob.png' } });
    await sendFriendRequest(prisma, alice, bob);
    const [request] = await listIncomingRequests(prisma, bob);
    await respondToFriendRequest(prisma, bob, request!.friendshipId, true);

    // Bob never picked a name, so he's shown by his auto "Player<publicId>".
    const bobPublicId = (await prisma.user.findUniqueOrThrow({ where: { id: bob } })).publicId;
    expect(await listFriends(prisma, alice)).toEqual([
      expect.objectContaining({ userId: bob, name: `Player${bobPublicId}`, avatarPresetId: null, avatarUrl: 'https://example.com/bob.png' }),
    ]);
    expect(await listFriends(prisma, bob)).toEqual([
      expect.objectContaining({ userId: alice, name: 'Alice A', avatarPresetId: 3, avatarUrl: null }),
    ]);
  });

  it('rejecting removes it from the pending list without creating a friendship', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await sendFriendRequest(prisma, alice, bob);
    const [request] = await listIncomingRequests(prisma, bob);

    await respondToFriendRequest(prisma, bob, request!.friendshipId, false);

    expect(await listFriends(prisma, bob)).toEqual([]);
    expect(await listIncomingRequests(prisma, bob)).toEqual([]);
  });

  it('refuses when the caller is not the recipient', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await sendFriendRequest(prisma, alice, bob);
    const [request] = await listIncomingRequests(prisma, bob);

    await expect(respondToFriendRequest(prisma, alice, request!.friendshipId, true)).rejects.toThrow(FriendError);
  });

  it('refuses responding to an already-resolved request', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await sendFriendRequest(prisma, alice, bob);
    const [request] = await listIncomingRequests(prisma, bob);
    await respondToFriendRequest(prisma, bob, request!.friendshipId, true);

    await expect(respondToFriendRequest(prisma, bob, request!.friendshipId, false)).rejects.toThrow(FriendError);
  });
});

describe('removeFriend', () => {
  it('removes the friendship from either side', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await sendFriendRequest(prisma, alice, bob);
    const [request] = await listIncomingRequests(prisma, bob);
    await respondToFriendRequest(prisma, bob, request!.friendshipId, true);
    const [friendship] = await listFriends(prisma, alice);

    await removeFriend(prisma, bob, friendship!.friendshipId);

    expect(await listFriends(prisma, alice)).toEqual([]);
    expect(await listFriends(prisma, bob)).toEqual([]);
  });

  it('refuses when the caller is not part of the friendship', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    const stranger = await makeUser();
    await sendFriendRequest(prisma, alice, bob);
    const [request] = await listIncomingRequests(prisma, bob);
    await respondToFriendRequest(prisma, bob, request!.friendshipId, true);
    const [friendship] = await listFriends(prisma, alice);

    await expect(removeFriend(prisma, stranger, friendship!.friendshipId)).rejects.toThrow(FriendError);
  });
});
