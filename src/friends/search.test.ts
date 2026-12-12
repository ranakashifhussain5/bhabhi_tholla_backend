import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { nameFields } from '../profile/displayName.js';
import { searchUsers } from './search.js';

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await prisma.$disconnect();
});

function makeUser(name?: string) {
  return prisma.user.create({ data: name ? nameFields(name) : {} });
}

describe('searchUsers', () => {
  it('finds users whose name starts with the query, case-insensitively', async () => {
    const alice = await makeUser('Alice99');
    await makeUser('Bob');
    const searcher = await makeUser();

    const results = await searchUsers(prisma, 'ALI', searcher.id);

    expect(results).toEqual([
      { userId: alice.id, publicId: alice.publicId, name: 'Alice99', avatarPresetId: null, avatarUrl: null },
    ]);
  });

  it('finds exactly one user by their full 10-digit publicId, with or without a leading #', async () => {
    const alice = await makeUser('Alice');
    const searcher = await makeUser();

    expect((await searchUsers(prisma, alice.publicId, searcher.id)).map((r) => r.userId)).toEqual([alice.id]);
    expect((await searchUsers(prisma, ` #${alice.publicId} `, searcher.id)).map((r) => r.userId)).toEqual([alice.id]);
  });

  it('never prefix-matches a partial publicId', async () => {
    const alice = await makeUser('Alice');
    const searcher = await makeUser();

    expect(await searchUsers(prisma, alice.publicId.slice(0, 6), searcher.id)).toEqual([]);
  });

  it('shows the auto name for a user who has no name stored', async () => {
    const guest = await makeUser();
    const searcher = await makeUser();

    const [result] = await searchUsers(prisma, guest.publicId, searcher.id);
    expect(result?.name).toBe(`Player${guest.publicId}`);
  });

  it('excludes the caller themselves', async () => {
    const alice = await makeUser('alice99');

    expect(await searchUsers(prisma, 'ali', alice.id)).toEqual([]);
    expect(await searchUsers(prisma, alice.publicId, alice.id)).toEqual([]);
  });
});
