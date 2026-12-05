import { normalizeEmail } from '../auth/link.js';
import { verifyPassword } from '../auth/password.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { ProfileError } from './errors.js';

/**
 * Changes the email on an already-linked account. Requires the current
 * password rather than a verify-the-new-address flow (no email-sending
 * service is set up yet) - this is weaker than verification (a typo'd
 * address is never caught), but still requires something an attacker
 * holding only a stolen access token wouldn't have.
 */
export async function changeEmail(
  prisma: PrismaClient,
  userId: string,
  newEmail: string,
  password: string,
): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new ProfileError('user-not-found');

  // A guest who never linked a password has nothing to confirm against -
  // they should use /auth/link to set their first email, not this.
  if (!user.passwordHash || !(await verifyPassword(password, user.passwordHash))) {
    throw new ProfileError('invalid-password');
  }

  const normalizedEmail = normalizeEmail(newEmail);
  try {
    await prisma.user.update({ where: { id: userId }, data: { email: normalizedEmail } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new ProfileError('email-already-in-use');
    }
    throw err;
  }
}
