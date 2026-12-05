import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { PRESET_AVATAR_COUNT, setAvatarPreset } from './avatarPresets.js';
import { ProfileError } from './errors.js';

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function makeUser(): Promise<string> {
  const user = await prisma.user.create({ data: {} });
  return user.id;
}

describe('setAvatarPreset', () => {
  it('sets a valid preset id', async () => {
    const alice = await makeUser();
    await setAvatarPreset(prisma, alice, 1);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.avatarPresetId).toBe(1);
  });

  it('clears any previously uploaded custom avatar', async () => {
    const alice = await prisma.user.create({ data: { avatarUrl: 'https://example.com/old.png' } });
    await setAvatarPreset(prisma, alice.id, 2);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
    expect(user.avatarUrl).toBeNull();
    expect(user.avatarPresetId).toBe(2);
  });

  it('rejects a preset id below the valid range', async () => {
    const alice = await makeUser();
    await expect(setAvatarPreset(prisma, alice, 0)).rejects.toThrow(ProfileError);
  });

  it('rejects a preset id above the valid range', async () => {
    const alice = await makeUser();
    await expect(setAvatarPreset(prisma, alice, PRESET_AVATAR_COUNT + 1)).rejects.toThrow(ProfileError);
  });
});
