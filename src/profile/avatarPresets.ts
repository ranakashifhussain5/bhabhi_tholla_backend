import type { PrismaClient } from '../generated/prisma/client.js';
import { ProfileError } from './errors.js';

/**
 * IDs only - the actual artwork is bundled in the client app, not served by
 * this backend. Keeps "pick a preset" free of any upload/storage/moderation
 * concern; the count is arbitrary and can grow as the app adds artwork.
 */
export const PRESET_AVATAR_COUNT = 12;

/** Sets the caller's avatar to a built-in preset, clearing any custom upload (the two are mutually exclusive). */
export async function setAvatarPreset(prisma: PrismaClient, userId: string, presetId: number): Promise<void> {
  if (!Number.isInteger(presetId) || presetId < 1 || presetId > PRESET_AVATAR_COUNT) {
    throw new ProfileError('invalid-avatar-preset');
  }

  const result = await prisma.user.updateMany({
    where: { id: userId },
    data: { avatarPresetId: presetId, avatarUrl: null },
  });
  if (result.count === 0) throw new ProfileError('user-not-found');
}
