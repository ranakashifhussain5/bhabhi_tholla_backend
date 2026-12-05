import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from './client.js';
import { listPointsHistory } from './pointsHistory.js';
import { resetDb } from './testHelpers.js';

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

async function makeGame(options: {
  mode?: string;
  affectsRank?: boolean;
  playerCount?: number;
  startedAt: Date;
  endedAt: Date;
}): Promise<string> {
  const game = await prisma.game.create({
    data: {
      mode: options.mode ?? 'quickplay',
      affectsRank: options.affectsRank ?? true,
      playerCount: options.playerCount ?? 4,
      startedAt: options.startedAt,
      endedAt: options.endedAt,
    },
  });
  return game.id;
}

describe('listPointsHistory', () => {
  it('returns the user\'s own matches, most recently finished first', async () => {
    const alice = await makeUser();
    const older = await makeGame({ startedAt: new Date('2026-01-01T00:00:00Z'), endedAt: new Date('2026-01-01T00:20:00Z') });
    const newer = await makeGame({ startedAt: new Date('2026-01-02T00:00:00Z'), endedAt: new Date('2026-01-02T00:20:00Z') });
    await prisma.gameParticipant.create({
      data: { gameId: older, userId: alice, seat: 0, position: 1, pointsDelta: 30 },
    });
    await prisma.gameParticipant.create({
      data: { gameId: newer, userId: alice, seat: 1, position: 4, pointsDelta: -25 },
    });

    const history = await listPointsHistory(prisma, alice);
    expect(history.map((h) => h.gameId)).toEqual([newer, older]);
    expect(history[0]?.pointsDelta).toBe(-25);
    expect(history[1]?.pointsDelta).toBe(30);
  });

  it('does not include another player\'s matches', async () => {
    const alice = await makeUser();
    const bob = await makeUser();
    const game = await makeGame({ startedAt: new Date(), endedAt: new Date() });
    await prisma.gameParticipant.create({ data: { gameId: game, userId: bob, seat: 0, position: 1, pointsDelta: 30 } });

    expect(await listPointsHistory(prisma, alice)).toEqual([]);
  });

  it('includes mode, playerCount, affectsRank and quitVoluntarily', async () => {
    const alice = await makeUser();
    const game = await makeGame({ mode: 'privateroom', affectsRank: false, playerCount: 3, startedAt: new Date(), endedAt: new Date() });
    await prisma.gameParticipant.create({
      data: { gameId: game, userId: alice, seat: 2, position: 2, pointsDelta: 0, quitVoluntarily: true },
    });

    const [entry] = await listPointsHistory(prisma, alice);
    expect(entry).toMatchObject({
      mode: 'privateroom',
      affectsRank: false,
      playerCount: 3,
      position: 2,
      pointsDelta: 0,
      quitVoluntarily: true,
    });
  });

  it('pages backwards through history with `before`', async () => {
    const alice = await makeUser();
    const oldest = await makeGame({ startedAt: new Date('2026-01-01T00:00:00Z'), endedAt: new Date('2026-01-01T00:20:00Z') });
    const middle = await makeGame({ startedAt: new Date('2026-01-02T00:00:00Z'), endedAt: new Date('2026-01-02T00:20:00Z') });
    for (const [gameId, seat] of [[oldest, 0], [middle, 1]] as const) {
      await prisma.gameParticipant.create({ data: { gameId, userId: alice, seat, position: 1, pointsDelta: 30 } });
    }

    const page = await listPointsHistory(prisma, alice, new Date('2026-01-02T00:20:00Z'));
    expect(page.map((h) => h.gameId)).toEqual([oldest]);
  });
});
