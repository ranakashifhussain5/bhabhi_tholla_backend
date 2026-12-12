import type { PrismaClient } from '../generated/prisma/client.js';
import { assignAutoName } from '../profile/displayName.js';
import { issueTokenPair } from './jwt.js';
import type { JwtSecrets, TokenPair } from './jwt.js';

export interface GuestSession {
  userId: string;
  /** The new user's 10-digit public player number (DB-generated). */
  publicId: string;
  /** Their display name: the auto "Player<publicId>" unless one was chosen at signup. */
  name: string;
  tokens: TokenPair;
}

/** First contact: a brand new guest identity, no email/password required to start playing. Gets a publicId and the auto name "Player<publicId>", changeable later. */
export async function createGuestSession(
  prisma: PrismaClient,
  secrets: JwtSecrets,
): Promise<GuestSession> {
  const user = await prisma.user.create({ data: {} });
  const name = await assignAutoName(prisma, user);
  const tokens = await issueTokenPair(user.id, secrets, user.tokenVersion);
  return { userId: user.id, publicId: user.publicId, name, tokens };
}
