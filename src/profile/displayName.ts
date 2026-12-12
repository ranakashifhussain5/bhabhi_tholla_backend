import { defaultProfanityFilter } from '../chat/index.js';
import type { ProfanityFilter } from '../chat/index.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { ProfileError } from './errors.js';

export const NAME_MIN_LENGTH = 3;
export const NAME_MAX_LENGTH = 20;

// ASCII letters, digits, single spaces and underscores only: keeps names
// typeable for everyone searching for them, and rules out look-alike
// Unicode characters that would let someone pass as another player.
const NAME_PATTERN = /^[A-Za-z0-9_ ]+$/;

// "Player<digits>" is the auto name every guest starts with (see
// autoNameFor) - reserved so nobody can claim one that looks like another
// player's auto name.
const RESERVED_AUTO_NAME_PATTERN = /^player\s*_?\d+$/i;

/** Trims and collapses inner whitespace runs to one space - the stored form of a display name. */
export function normalizeName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

/** The case-insensitive uniqueness key stored alongside a name (User.nameKey). */
export function nameKeyOf(name: string): string {
  return name.toLowerCase();
}

/** The name a user gets until they pick one: unique because publicId is. */
export function autoNameFor(publicId: string): string {
  return `Player${publicId}`;
}

/** What to call a user anywhere a name is shown - their name, else their auto name. */
export function displayNameOf(user: { name: string | null; publicId: string }): string {
  return user.name ?? autoNameFor(user.publicId);
}

export interface ValidateNameOptions {
  profanityFilter?: ProfanityFilter;
}

/** Normalizes [raw] and checks it's an allowed display name; throws `ProfileError('invalid-name')` otherwise. */
export function validateName(raw: string, options: ValidateNameOptions = {}): string {
  const filter = options.profanityFilter ?? defaultProfanityFilter;
  const name = normalizeName(raw);

  const lengthValid = name.length >= NAME_MIN_LENGTH && name.length <= NAME_MAX_LENGTH;
  if (
    !lengthValid ||
    !NAME_PATTERN.test(name) ||
    RESERVED_AUTO_NAME_PATTERN.test(name) ||
    filter.containsProfanity(name)
  ) {
    throw new ProfileError('invalid-name');
  }
  return name;
}

/** The two columns a display name is stored in - always written together. */
export function nameFields(name: string): { name: string; nameKey: string } {
  return { name, nameKey: nameKeyOf(name) };
}

/** Whether a unique-constraint violation (P2002) came from User.nameKey rather than another unique column. */
export function isNameTakenError(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') return false;
  return JSON.stringify(err.meta ?? {}).includes('nameKey');
}

/** Gives a freshly created user their auto name ("Player<publicId>"). */
export async function assignAutoName(prisma: PrismaClient, user: { id: string; publicId: string }): Promise<string> {
  const name = autoNameFor(user.publicId);
  await prisma.user.update({ where: { id: user.id }, data: nameFields(name) });
  return name;
}
