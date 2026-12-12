import type { ProfanityFilter } from '../chat/index.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { isNameTakenError, nameFields, validateName } from './displayName.js';
import { ProfileError } from './errors.js';

export interface SetNameOptions {
  profanityFilter?: ProfanityFilter;
}

/**
 * Sets/changes the caller's display name. No cooldown, but names are unique
 * case-insensitively: 400 `invalid-name` for a name breaking the rules (see
 * displayName.ts), 409 `name-already-taken` when another player has it.
 * Re-setting your own current name (even in different casing) is fine.
 */
export async function setName(
  prisma: PrismaClient,
  userId: string,
  name: string,
  options: SetNameOptions = {},
): Promise<string> {
  const valid = validateName(name, options);

  try {
    await prisma.user.update({ where: { id: userId }, data: nameFields(valid) });
  } catch (err) {
    if (isNameTakenError(err)) throw new ProfileError('name-already-taken');
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      throw new ProfileError('user-not-found');
    }
    throw err;
  }
  return valid;
}
