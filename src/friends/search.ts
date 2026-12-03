import type { PrismaClient } from '../generated/prisma/client.js';

// Capped so repeated queries can't be used to enumerate the whole user table.
export const SEARCH_RESULT_LIMIT = 20;

export interface FriendSearchResult {
  userId: string;
  username: string;
}

/** Prefix search by username, excluding the caller themselves. */
export async function searchUsersByUsername(
  prisma: PrismaClient,
  query: string,
  excludeUserId: string,
): Promise<FriendSearchResult[]> {
  const users = await prisma.user.findMany({
    where: {
      username: { startsWith: query, mode: 'insensitive' },
      id: { not: excludeUserId },
    },
    select: { id: true, username: true },
    take: SEARCH_RESULT_LIMIT,
  });

  return users
    .filter((u): u is { id: string; username: string } => u.username !== null)
    .map((u) => ({ userId: u.id, username: u.username }));
}
