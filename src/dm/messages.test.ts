import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { nameFields } from '../profile/displayName.js';
import { DmError } from './errors.js';
import { listConversations, listMessages, markAsRead, sendMessage } from './messages.js';

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function makeUser(name?: string): Promise<string> {
  const user = await prisma.user.create({ data: name ? nameFields(name) : {} });
  return user.id;
}

async function makeFriends(aId: string, bId: string): Promise<void> {
  await prisma.friendship.create({ data: { requesterId: aId, recipientId: bId, status: 'accepted' } });
}

describe('sendMessage', () => {
  it('sends a message between accepted friends', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await makeFriends(alice, bob);

    const message = await sendMessage(prisma, alice, bob, 'hey bob');

    expect(message.senderId).toBe(alice);
    expect(message.recipientId).toBe(bob);
    expect(message.text).toBe('hey bob');
    expect(message.readAt).toBeNull();
  });

  it('refuses to message a non-friend', async () => {
    const alice = await makeUser();
    const bob = await makeUser();

    await expect(sendMessage(prisma, alice, bob, 'hey')).rejects.toThrow(DmError);
  });

  it('refuses to message someone whose pending request was never accepted', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await prisma.friendship.create({ data: { requesterId: alice, recipientId: bob, status: 'pending' } });

    await expect(sendMessage(prisma, alice, bob, 'hey')).rejects.toThrow(DmError);
  });

  it('refuses messaging yourself', async () => {
    const alice = await makeUser();
    await expect(sendMessage(prisma, alice, alice, 'hey')).rejects.toThrow(DmError);
  });

  it('refuses an empty message', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await makeFriends(alice, bob);

    await expect(sendMessage(prisma, alice, bob, '   ')).rejects.toThrow(DmError);
  });

  it('refuses a message over the length limit', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await makeFriends(alice, bob);

    await expect(sendMessage(prisma, alice, bob, 'a'.repeat(2001))).rejects.toThrow(DmError);
  });

  it('refuses a profane message', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await makeFriends(alice, bob);

    await expect(sendMessage(prisma, alice, bob, 'chutiya')).rejects.toThrow(DmError);
  });
});

describe('listMessages', () => {
  it('returns a pair\'s thread in chronological order, both directions included', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await makeFriends(alice, bob);

    await sendMessage(prisma, alice, bob, 'hi');
    await sendMessage(prisma, bob, alice, 'hey back');

    const messages = await listMessages(prisma, alice, bob);
    expect(messages.map((m) => m.text)).toEqual(['hi', 'hey back']);
  });

  it('does not leak messages from an unrelated third party', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    const carol = await makeUser();
    await makeFriends(alice, bob);
    await makeFriends(alice, carol);

    await sendMessage(prisma, alice, bob, 'to bob');
    await sendMessage(prisma, alice, carol, 'to carol');

    const messages = await listMessages(prisma, alice, bob);
    expect(messages.map((m) => m.text)).toEqual(['to bob']);
  });

  it('refuses to list a thread with a non-friend', async () => {
    const alice = await makeUser();
    const bob = await makeUser();

    await expect(listMessages(prisma, alice, bob)).rejects.toThrow(DmError);
  });
});

describe('markAsRead', () => {
  it('marks the other side\'s unread messages as read and leaves the caller\'s own sent messages untouched', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await makeFriends(alice, bob);

    await sendMessage(prisma, bob, alice, 'unread from bob');
    await sendMessage(prisma, alice, bob, 'sent by alice');

    const changed = await markAsRead(prisma, alice, bob);
    expect(changed).toBe(1);

    const messages = await listMessages(prisma, alice, bob);
    const fromBob = messages.find((m) => m.senderId === bob);
    const fromAlice = messages.find((m) => m.senderId === alice);
    expect(fromBob?.readAt).not.toBeNull();
    expect(fromAlice?.readAt).toBeNull();
  });

  it('is a no-op when there is nothing unread', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await makeFriends(alice, bob);

    expect(await markAsRead(prisma, alice, bob)).toBe(0);
  });
});

describe('listConversations', () => {
  it('includes every accepted friend, even one never messaged', async () => {
    const alice = await makeUser();
    const bob = await makeUser('bob');
    await makeFriends(alice, bob);

    const [conversation] = await listConversations(prisma, alice);
    expect(conversation?.userId).toBe(bob);
    expect(conversation?.name).toBe('bob');
    expect(conversation?.lastMessage).toBeNull();
    expect(conversation?.unreadCount).toBe(0);
  });

  it('reports the last message and whether it was sent by the caller', async () => {
    const alice = await makeUser();
    const bob = await makeUser('bob');
    await makeFriends(alice, bob);
    await sendMessage(prisma, bob, alice, 'first');
    await sendMessage(prisma, alice, bob, 'second');

    const [conversation] = await listConversations(prisma, alice);
    expect(conversation?.lastMessage?.text).toBe('second');
    expect(conversation?.lastMessage?.fromMe).toBe(true);
  });

  it('counts only unread messages sent to the caller', async () => {
    const alice = await makeUser();
    const bob = await makeUser('bob');
    await makeFriends(alice, bob);
    await sendMessage(prisma, bob, alice, 'one');
    await sendMessage(prisma, bob, alice, 'two');
    await sendMessage(prisma, alice, bob, 'reply');

    const [conversation] = await listConversations(prisma, alice);
    expect(conversation?.unreadCount).toBe(2);
  });

  it('sorts conversations by most recent activity', async () => {
    const alice = await makeUser();
    const bob = await makeUser('bob');
    const carol = await makeUser('carol');
    await makeFriends(alice, bob);
    await makeFriends(alice, carol);
    await sendMessage(prisma, alice, bob, 'older');
    await sendMessage(prisma, alice, carol, 'newer');

    const conversations = await listConversations(prisma, alice);
    expect(conversations.map((c) => c.name)).toEqual(['carol', 'bob']);
  });

  it('places a never-messaged friend after active conversations', async () => {
    const alice = await makeUser();
    const bob = await makeUser('bob');
    const carol = await makeUser('carol');
    await makeFriends(alice, bob);
    await makeFriends(alice, carol);
    await sendMessage(prisma, alice, bob, 'hi');

    const conversations = await listConversations(prisma, alice);
    expect(conversations.map((c) => c.name)).toEqual(['bob', 'carol']);
  });
});
