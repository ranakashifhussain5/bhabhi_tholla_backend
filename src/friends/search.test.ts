import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { searchUsersByUsername } from './search.js';

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('searchUsersByUsername', () => {
  it('finds users whose username starts with the query, case-insensitively', async () => {
    const alice = await prisma.user.create({ data: { username: 'Alice99' } });
    const searcher = await prisma.user.create({ data: {} });

    const results = await searchUsersByUsername(prisma, 'ali', searcher.id);

    expect(results).toEqual([{ userId: alice.id, username: 'Alice99' }]);
  });

  it('never includes the caller themselves', async () => {
    const alice = await prisma.user.create({ data: { username: 'alice99' } });

    const results = await searchUsersByUsername(prisma, 'ali', alice.id);

    expect(results).toEqual([]);
  });

  it('never includes users without a username', async () => {
    await prisma.user.create({ data: {} });
    const searcher = await prisma.user.create({ data: {} });

    const results = await searchUsersByUsername(prisma, 'a', searcher.id);

    expect(results).toEqual([]);
  });
});
