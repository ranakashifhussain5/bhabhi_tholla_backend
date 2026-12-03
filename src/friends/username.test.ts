import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { FriendError } from './errors.js';
import { setUsername, USERNAME_CHANGE_COOLDOWN_MS } from './username.js';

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

describe('setUsername', () => {
  it('sets a valid username', async () => {
    const alice = await makeUser();
    await setUsername(prisma, alice, 'alice_99');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.username).toBe('alice_99');
    expect(user.usernameChangedAt).not.toBeNull();
  });

  it('rejects a username that is too short', async () => {
    const alice = await makeUser();
    await expect(setUsername(prisma, alice, 'ab')).rejects.toThrow(FriendError);
  });

  it('rejects a username with disallowed characters', async () => {
    const alice = await makeUser();
    await expect(setUsername(prisma, alice, 'alice!!')).rejects.toThrow(FriendError);
  });

  it('rejects a username that fails the profanity filter', async () => {
    const alice = await makeUser();
    await expect(setUsername(prisma, alice, 'chutiya123')).rejects.toThrow(FriendError);
  });

  it('rejects a username already taken by someone else', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await setUsername(prisma, alice, 'takenname');

    await expect(setUsername(prisma, bob, 'takenname')).rejects.toThrow(FriendError);
  });

  it('rejects a second change within the cooldown window', async () => {
    const alice = await makeUser();
    await setUsername(prisma, alice, 'firstname');

    await expect(setUsername(prisma, alice, 'secondname')).rejects.toThrow(FriendError);
  });

  it('allows a change once the cooldown has passed', async () => {
    const alice = await makeUser();
    const past = new Date(Date.now() - USERNAME_CHANGE_COOLDOWN_MS - 1000);
    await setUsername(prisma, alice, 'firstname', { now: past });

    await setUsername(prisma, alice, 'secondname');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.username).toBe('secondname');
  });
});
