import type { PrismaClient } from '../generated/prisma/client.js';

export const POINTS_HISTORY_PAGE_SIZE = 20;

export interface PointsHistoryEntry {
  gameId: string;
  mode: string;
  affectsRank: boolean;
  playerCount: number;
  position: number;
  pointsDelta: number;
  quitVoluntarily: boolean;
  startedAt: Date;
  endedAt: Date;
}

/**
 * A user's past matches, most recently finished first - every field here
 * already exists on `Game`/`GameParticipant` (written once by
 * persistGameResult when a game ends), so this is a read-only query, no
 * schema change. `before` pages backwards through history by `endedAt`.
 */
export async function listPointsHistory(
  prisma: PrismaClient,
  userId: string,
  before?: Date,
): Promise<PointsHistoryEntry[]> {
  const participations = await prisma.gameParticipant.findMany({
    where: { userId, ...(before ? { game: { endedAt: { lt: before } } } : {}) },
    include: { game: true },
    orderBy: { game: { endedAt: 'desc' } },
    take: POINTS_HISTORY_PAGE_SIZE,
  });

  return participations.map((p) => ({
    gameId: p.gameId,
    mode: p.game.mode,
    affectsRank: p.game.affectsRank,
    playerCount: p.game.playerCount,
    position: p.position,
    pointsDelta: p.pointsDelta,
    quitVoluntarily: p.quitVoluntarily,
    startedAt: p.game.startedAt,
    endedAt: p.game.endedAt,
  }));
}
