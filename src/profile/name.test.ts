import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { ProfileError } from './errors.js';
import { NAME_MAX_LENGTH, setName } from './name.js';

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

describe('setName', () => {
  it('sets a valid display name', async () => {
    const alice = await makeUser();
    await setName(prisma, alice, 'Alice');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.name).toBe('Alice');
  });

  it('trims surrounding whitespace', async () => {
    const alice = await makeUser();
    await setName(prisma, alice, '  Alice  ');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.name).toBe('Alice');
  });

  it('allows the same name to be reused by another user (no uniqueness)', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await setName(prisma, alice, 'Same Name');

    await expect(setName(prisma, bob, 'Same Name')).resolves.toBeUndefined();
  });

  it('allows changing the name again immediately (no cooldown)', async () => {
    const alice = await makeUser();
    await setName(prisma, alice, 'First');
    await setName(prisma, alice, 'Second');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.name).toBe('Second');
  });

  it('rejects an empty name', async () => {
    const alice = await makeUser();
    await expect(setName(prisma, alice, '   ')).rejects.toThrow(ProfileError);
  });

  it('rejects a name longer than the max length', async () => {
    const alice = await makeUser();
    await expect(setName(prisma, alice, 'a'.repeat(NAME_MAX_LENGTH + 1))).rejects.toThrow(ProfileError);
  });

  it('rejects a name that fails the profanity filter', async () => {
    const alice = await makeUser();
    await expect(setName(prisma, alice, 'chutiya')).rejects.toThrow(ProfileError);
  });
});
