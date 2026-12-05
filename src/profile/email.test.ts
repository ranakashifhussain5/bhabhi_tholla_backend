import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../auth/password.js';
import { prisma } from '../db/client.js';
import { resetDb } from '../db/testHelpers.js';
import { changeEmail } from './email.js';
import { ProfileError } from './errors.js';

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function makeLinkedUser(email: string, password: string): Promise<string> {
  const passwordHash = await hashPassword(password);
  const user = await prisma.user.create({ data: { email, passwordHash } });
  return user.id;
}

describe('changeEmail', () => {
  it('changes the email when the password matches', async () => {
    const alice = await makeLinkedUser('alice@example.com', 'correct-password');
    await changeEmail(prisma, alice, 'alice-new@example.com', 'correct-password');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.email).toBe('alice-new@example.com');
  });

  it('normalizes the new email (trim + lowercase)', async () => {
    const alice = await makeLinkedUser('alice@example.com', 'correct-password');
    await changeEmail(prisma, alice, '  Alice-New@Example.com  ', 'correct-password');

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.email).toBe('alice-new@example.com');
  });

  it('rejects a wrong password', async () => {
    const alice = await makeLinkedUser('alice@example.com', 'correct-password');
    await expect(changeEmail(prisma, alice, 'alice-new@example.com', 'wrong-password')).rejects.toThrow(ProfileError);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: alice } });
    expect(user.email).toBe('alice@example.com');
  });

  it('rejects a guest with no password set', async () => {
    const guest = await prisma.user.create({ data: {} });
    await expect(changeEmail(prisma, guest.id, 'guest@example.com', 'anything')).rejects.toThrow(ProfileError);
  });

  it('rejects an email already in use by someone else', async () => {
    const alice = await makeLinkedUser('alice@example.com', 'correct-password');
    await makeLinkedUser('bob@example.com', 'bobs-password');

    await expect(changeEmail(prisma, alice, 'bob@example.com', 'correct-password')).rejects.toThrow(ProfileError);
  });
});
