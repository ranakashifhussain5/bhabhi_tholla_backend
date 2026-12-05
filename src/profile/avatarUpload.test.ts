import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { initCloudinary, uploadAvatar } from './avatarUpload.js';
import { ProfileError } from './errors.js';

// A real upload needs real Cloudinary credentials and network access, out of
// scope for a unit test - only the "not configured" guard path is covered here.
beforeEach(async () => {
  await resetDb();
  initCloudinary(null);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('uploadAvatar (unconfigured)', () => {
  it('rejects when Cloudinary is not configured', async () => {
    const user = await prisma.user.create({ data: {} });
    await expect(uploadAvatar(prisma, user.id, Buffer.from('fake-image'), 'image/png')).rejects.toThrow(ProfileError);
  });
});
