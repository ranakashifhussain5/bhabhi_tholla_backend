import type { PrismaClient } from '../generated/prisma/client.js';
import { displayNameOf, nameKeyOf, normalizeName } from '../profile/displayName.js';

// Capped so repeated queries can't be used to enumerate the whole user table.
export const SEARCH_RESULT_LIMIT = 20;

// A full 10-digit public player number - optionally written "#1234567890".
const PUBLIC_ID_QUERY_PATTERN = /^#?(\d{10})$/;

export interface FriendSearchResult {
  userId: string;
  publicId: string;
  name: string;
  avatarPresetId: number | null;
  avatarUrl: string | null;
}

const resultSelect = { id: true, publicId: true, name: true, avatarPresetId: true, avatarUrl: true } as const;

/**
 * Finds players to add as friends, excluding the caller themselves. A full
 * 10-digit number (optionally "#"-prefixed) is an exact publicId lookup -
 * never a prefix match, so the number space can't be walked digit by digit.
 * Anything else is a case-insensitive "starts with" on the display name.
 */
export async function searchUsers(
  prisma: PrismaClient,
  query: string,
  excludeUserId: string,
): Promise<FriendSearchResult[]> {
  const trimmed = query.trim();
  const idMatch = PUBLIC_ID_QUERY_PATTERN.exec(trimmed);

  const users = idMatch
    ? await prisma.user.findMany({
        where: { publicId: idMatch[1]!, id: { not: excludeUserId } },
        select: resultSelect,
      })
    : await prisma.user.findMany({
        where: { nameKey: { startsWith: nameKeyOf(normalizeName(trimmed)) }, id: { not: excludeUserId } },
        select: resultSelect,
        orderBy: { nameKey: 'asc' },
        take: SEARCH_RESULT_LIMIT,
      });

  return users.map((u) => ({
    userId: u.id,
    publicId: u.publicId,
    name: displayNameOf(u),
    avatarPresetId: u.avatarPresetId,
    avatarUrl: u.avatarUrl,
  }));
}
