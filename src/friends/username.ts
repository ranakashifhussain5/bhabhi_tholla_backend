import { defaultProfanityFilter } from '../chat/index.js';
import type { ProfanityFilter } from '../chat/index.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { FriendError } from './errors.js';

export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 20;
// See plans/pending/friends-system.md's decision log: without a cooldown a
// player could cycle usernames to dodge a block or impersonate someone.
export const USERNAME_CHANGE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

const USERNAME_PATTERN = /^[a-zA-Z0-9_]+$/;

export interface SetUsernameOptions {
  profanityFilter?: ProfanityFilter;
  now?: Date;
}

/** Sets or changes the caller's public handle - distinct from the private email used for login. */
export async function setUsername(
  prisma: PrismaClient,
  userId: string,
  username: string,
  options: SetUsernameOptions = {},
): Promise<void> {
  const filter = options.profanityFilter ?? defaultProfanityFilter;
  const now = options.now ?? new Date();

  const lengthValid = username.length >= USERNAME_MIN_LENGTH && username.length <= USERNAME_MAX_LENGTH;
  if (!lengthValid || !USERNAME_PATTERN.test(username) || filter.containsProfanity(username)) {
    throw new FriendError('invalid-username');
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new FriendError('user-not-found');

  if (user.usernameChangedAt && now.getTime() - user.usernameChangedAt.getTime() < USERNAME_CHANGE_COOLDOWN_MS) {
    throw new FriendError('username-change-cooldown');
  }

  try {
    await prisma.user.update({ where: { id: userId }, data: { username, usernameChangedAt: now } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new FriendError('username-already-taken');
    }
    throw err;
  }
}
