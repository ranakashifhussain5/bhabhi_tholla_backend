import { defaultProfanityFilter } from '../chat/index.js';
import type { ProfanityFilter } from '../chat/index.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { ProfileError } from './errors.js';

export const NAME_MIN_LENGTH = 1;
export const NAME_MAX_LENGTH = 50;

export interface SetNameOptions {
  profanityFilter?: ProfanityFilter;
}

/** Sets/changes the caller's display name - unlike username, freely editable: no cooldown, no uniqueness requirement. */
export async function setName(
  prisma: PrismaClient,
  userId: string,
  name: string,
  options: SetNameOptions = {},
): Promise<void> {
  const filter = options.profanityFilter ?? defaultProfanityFilter;
  const trimmed = name.trim();

  const lengthValid = trimmed.length >= NAME_MIN_LENGTH && trimmed.length <= NAME_MAX_LENGTH;
  if (!lengthValid || filter.containsProfanity(trimmed)) {
    throw new ProfileError('invalid-name');
  }

  const result = await prisma.user.updateMany({ where: { id: userId }, data: { name: trimmed } });
  if (result.count === 0) throw new ProfileError('user-not-found');
}
