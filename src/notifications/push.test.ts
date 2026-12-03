import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { initPush, isConfigured, sendPush, sendPushToUser } from './push.js';

// initializeApp() can only run once per process without extra plumbing
// (naming a distinct app), so these tests never call initPush with real
// credentials - only the "unconfigured" guard path is exercised here. The
// configured path needs real Firebase credentials and network access
// anyway, which is out of scope for a unit test.
beforeEach(async () => {
  await resetDb();
  initPush(null);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('push notifications (unconfigured)', () => {
  it('reports not configured when initialized with null', () => {
    expect(isConfigured()).toBe(false);
  });

  it('sendPush resolves without throwing when unconfigured', async () => {
    await expect(sendPush('some-token', 'friend:request', { fromUserId: 'x' })).resolves.toBeUndefined();
  });

  it('sendPushToUser is a no-op when unconfigured, even for a user with a registered token', async () => {
    const user = await prisma.user.create({ data: { fcmToken: 'device-token' } });
    await expect(
      sendPushToUser(prisma, user.id, 'friend:accepted', { byUserId: 'x' }),
    ).resolves.toBeUndefined();
  });

  it('sendPushToUser is a no-op for a user with no registered token', async () => {
    const user = await prisma.user.create({ data: {} });
    await expect(sendPushToUser(prisma, user.id, 'friend:invite', {})).resolves.toBeUndefined();
  });
});
