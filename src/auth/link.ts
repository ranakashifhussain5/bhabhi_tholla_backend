import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { assignAutoName, isNameTakenError, nameFields, validateName } from '../profile/displayName.js';
import type { GuestSession } from './guest.js';
import { issueTokenPair } from './jwt.js';
import type { JwtSecrets, TokenPair } from './jwt.js';
import { hashPassword, verifyPassword } from './password.js';

export class AuthError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'AuthError';
  }
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Upgrades an existing (guest) user in place with an email/password - no new
 * row, no lost history. Setting/changing a password bumps tokenVersion,
 * which immediately invalidates every refresh token issued before this call
 * (any other signed-in device has to log in again) - the fresh pair returned
 * here is this device's replacement so it isn't logged out by its own
 * action.
 */
export async function linkEmailPassword(
  prisma: PrismaClient,
  secrets: JwtSecrets,
  userId: string,
  email: string,
  password: string,
): Promise<TokenPair> {
  const normalizedEmail = normalizeEmail(email);
  const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
  if (existing && existing.id !== userId) {
    throw new AuthError('email-already-in-use');
  }

  const passwordHash = await hashPassword(password);
  try {
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { email: normalizedEmail, passwordHash, tokenVersion: { increment: 1 } },
    });
    return issueTokenPair(userId, secrets, updated.tokenVersion);
  } catch (err) {
    // The findUnique check above can't see a concurrent link racing it to
    // the same email; the DB's unique constraint is the real guard, so
    // translate its violation into the same clean error as the check.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new AuthError('email-already-in-use');
    }
    throw err;
  }
}

/**
 * Creates a brand new account directly from an email/password, with no
 * guest step first - for someone who wants to sign up rather than play as
 * a guest. Distinct from `linkEmailPassword`, which upgrades an *existing*
 * (already-authenticated) user instead of creating a new row.
 *
 * [name] is the display name they chose on the signup form, validated
 * like `setName` (`invalid-name`, `name-already-taken`); left out, they get
 * the same auto "Player<publicId>" a guest gets.
 */
export async function signupWithEmailPassword(
  prisma: PrismaClient,
  secrets: JwtSecrets,
  email: string,
  password: string,
  name?: string,
): Promise<GuestSession> {
  const normalizedEmail = normalizeEmail(email);
  let chosenName: string | undefined;
  if (name !== undefined) {
    try {
      chosenName = validateName(name);
    } catch {
      throw new AuthError('invalid-name');
    }
  }
  const passwordHash = await hashPassword(password);

  try {
    const user = await prisma.user.create({
      data: { email: normalizedEmail, passwordHash, ...(chosenName ? nameFields(chosenName) : {}) },
    });
    const finalName = chosenName ?? (await assignAutoName(prisma, user));
    const tokens = await issueTokenPair(user.id, secrets, user.tokenVersion);
    return { userId: user.id, publicId: user.publicId, name: finalName, tokens };
  } catch (err) {
    if (isNameTakenError(err)) throw new AuthError('name-already-taken');
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new AuthError('email-already-in-use');
    }
    throw err;
  }
}

/** Lets a player who linked email/password on one device get back into the same account from another. */
export async function loginWithEmailPassword(
  prisma: PrismaClient,
  secrets: JwtSecrets,
  email: string,
  password: string,
): Promise<TokenPair> {
  const user = await prisma.user.findUnique({ where: { email: normalizeEmail(email) } });
  if (!user?.passwordHash || !(await verifyPassword(password, user.passwordHash))) {
    throw new AuthError('invalid-credentials');
  }

  return issueTokenPair(user.id, secrets, user.tokenVersion);
}
