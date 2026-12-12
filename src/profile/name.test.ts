import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { NAME_MAX_LENGTH } from './displayName.js';
import { ProfileError } from './errors.js';
import { setName } from './name.js';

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

async function reasonOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return err instanceof ProfileError ? err.reason : String(err);
  }
}

describe('setName', () => {
  it('sets a valid display name, storing its lowercased uniqueness key alongside', async () => {
    const alice = await makeUser();
    await expect(setName(prisma, alice, 'Alice')).resolves.toBe('Alice');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.name).toBe('Alice');
    expect(user.nameKey).toBe('alice');
  });

  it('trims surrounding whitespace and collapses inner runs', async () => {
    const alice = await makeUser();
    await setName(prisma, alice, '  Ali    Khan  ');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.name).toBe('Ali Khan');
  });

  it('refuses a name another player already has, ignoring case', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await setName(prisma, alice, 'Same Name');

    expect(await reasonOf(setName(prisma, bob, 'same NAME'))).toBe('name-already-taken');
  });

  it('frees the old name once its owner changes it', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    await setName(prisma, alice, 'Wanted');
    await setName(prisma, alice, 'Something Else');

    await expect(setName(prisma, bob, 'Wanted')).resolves.toBe('Wanted');
  });

  it("lets a player re-set their own name, even in different casing", async () => {
    const alice = await makeUser();
    await setName(prisma, alice, 'alice');

    await expect(setName(prisma, alice, 'ALICE')).resolves.toBe('ALICE');
  });

  it('allows changing the name again immediately (no cooldown)', async () => {
    const alice = await makeUser();
    await setName(prisma, alice, 'First');
    await setName(prisma, alice, 'Second');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.name).toBe('Second');
  });

  it('rejects an empty or too-short name', async () => {
    const alice = await makeUser();
    expect(await reasonOf(setName(prisma, alice, '   '))).toBe('invalid-name');
    expect(await reasonOf(setName(prisma, alice, 'ab'))).toBe('invalid-name');
  });

  it('rejects a name longer than the max length', async () => {
    const alice = await makeUser();
    expect(await reasonOf(setName(prisma, alice, 'a'.repeat(NAME_MAX_LENGTH + 1)))).toBe('invalid-name');
  });

  it('rejects characters outside letters, digits, spaces and underscores', async () => {
    const alice = await makeUser();
    expect(await reasonOf(setName(prisma, alice, 'ali@khan'))).toBe('invalid-name');
    // A Cyrillic "а" that looks just like the Latin one.
    expect(await reasonOf(setName(prisma, alice, 'Аli'))).toBe('invalid-name');
  });

  it("rejects a name shaped like a guest's auto name", async () => {
    const alice = await makeUser();
    expect(await reasonOf(setName(prisma, alice, 'Player1234567890'))).toBe('invalid-name');
    expect(await reasonOf(setName(prisma, alice, 'player 42'))).toBe('invalid-name');
  });

  it('rejects a name that fails the profanity filter', async () => {
    const alice = await makeUser();
    expect(await reasonOf(setName(prisma, alice, 'chutiya'))).toBe('invalid-name');
  });

  it('reports a missing user', async () => {
    expect(await reasonOf(setName(prisma, '00000000-0000-0000-0000-000000000000', 'Ghost'))).toBe('user-not-found');
  });
});
