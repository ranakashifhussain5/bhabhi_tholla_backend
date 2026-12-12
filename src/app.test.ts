import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { prisma } from './db/client.js';
import { resetDb } from './db/testHelpers.js';
import type { PresenceNotification, PresenceNotifier } from './realtime/presence.js';

interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

interface GuestSessionBody {
  userId: string;
  publicId: string;
  name: string;
  tokens: TokenPair;
}

interface LinkResponseBody {
  ok: boolean;
  tokens: TokenPair;
}

const jwtSecrets = { accessSecret: 'a'.repeat(32), refreshSecret: 'b'.repeat(32) };

function makeApp() {
  return buildApp({ prisma, jwtSecrets });
}

function asGuestSession(response: LightMyRequestResponse): GuestSessionBody {
  return response.json<GuestSessionBody>();
}

function asTokenPair(response: LightMyRequestResponse): TokenPair {
  return response.json<TokenPair>();
}

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('GET /health', () => {
  it('returns ok status', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });
});

describe('POST /auth/guest', () => {
  it('creates a new guest user and returns a token pair', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'POST', url: '/auth/guest' });

    expect(response.statusCode).toBe(200);
    const body = asGuestSession(response);
    expect(body.userId).toBeTruthy();
    expect(body.publicId).toMatch(/^[1-9]\d{9}$/);
    expect(body.name).toBe(`Player${body.publicId}`);
    expect(body.tokens.accessToken).toBeTruthy();
    expect(body.tokens.refreshToken).toBeTruthy();
  });

  it('rate-limits repeated guest creation from the same client', async () => {
    const app = await makeApp();

    for (let i = 0; i < 10; i++) {
      const response = await app.inject({ method: 'POST', url: '/auth/guest' });
      expect(response.statusCode).toBe(200);
    }

    const limited = await app.inject({ method: 'POST', url: '/auth/guest' });
    expect(limited.statusCode).toBe(429);
  });
});

describe('POST /auth/signup', () => {
  it('creates a new account directly from an email and password, no guest step', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: 'signup@example.com', password: 'password123' },
    });

    expect(response.statusCode).toBe(200);
    const body = asGuestSession(response);
    expect(body.userId).toBeTruthy();
    expect(body.tokens.accessToken).toBeTruthy();
    expect(body.tokens.refreshToken).toBeTruthy();

    const me = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${body.tokens.accessToken}` },
    });
    expect(me.json<{ email: string | null }>().email).toBe('signup@example.com');
    expect(body.name).toBe(`Player${body.publicId}`);
  });

  it('takes the display name chosen on the signup form', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: 'named@example.com', password: 'password123', name: '  Ali  Khan ' },
    });

    expect(response.statusCode).toBe(200);
    const body = asGuestSession(response);
    expect(body.name).toBe('Ali Khan');
    expect(body.publicId).toMatch(/^[1-9]\d{9}$/);
  });

  it('rejects an invalid display name with 400, creating no account', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: 'badname@example.com', password: 'password123', name: 'x' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid-name' });
    expect(await prisma.user.count({ where: { email: 'badname@example.com' } })).toBe(0);
  });

  it('rejects a display name someone already has with 409 name-already-taken', async () => {
    const app = await makeApp();
    await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: 'first@example.com', password: 'password123', name: 'Ali Khan' },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: 'second@example.com', password: 'password123', name: 'ali khan' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'name-already-taken' });
    expect(await prisma.user.count({ where: { email: 'second@example.com' } })).toBe(0);
  });

  it('rejects a malformed request body', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'POST', url: '/auth/signup', payload: {} });
    expect(response.statusCode).toBe(400);
  });

  it('rejects signing up with an email already in use', async () => {
    const app = await makeApp();
    await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: 'taken-signup@example.com', password: 'password123' },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: 'taken-signup@example.com', password: 'differentpass' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'email-already-in-use' });
  });
});

describe('POST /auth/refresh', () => {
  it('rotates a valid refresh token', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refreshToken: guest.tokens.refreshToken },
    });

    expect(response.statusCode).toBe(200);
    expect(asTokenPair(response).accessToken).toBeTruthy();
  });

  it('rejects a malformed request body', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'POST', url: '/auth/refresh', payload: {} });
    expect(response.statusCode).toBe(400);
  });

  it('rejects an invalid refresh token', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refreshToken: 'not-a-real-token' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('rejects a refresh token issued before a password change', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
    const staleRefreshToken = guest.tokens.refreshToken;

    await app.inject({
      method: 'POST',
      url: '/auth/link',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { email: 'stale-token@example.com', password: 'password123' },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refreshToken: staleRefreshToken },
    });
    expect(response.statusCode).toBe(401);
  });
});

describe('POST /auth/link and /auth/login', () => {
  it('links email/password to a guest, then logs in with them', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const linkResponse = await app.inject({
      method: 'POST',
      url: '/auth/link',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { email: 'player@example.com', password: 'password123' },
    });
    expect(linkResponse.statusCode).toBe(200);
    const linkBody = linkResponse.json<LinkResponseBody>();
    expect(linkBody.tokens.accessToken).toBeTruthy();
    expect(linkBody.tokens.refreshToken).toBeTruthy();

    const loginResponse = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'player@example.com', password: 'password123' },
    });
    expect(loginResponse.statusCode).toBe(200);
    expect(asTokenPair(loginResponse).accessToken).toBeTruthy();
  });

  it('rejects a password over the length cap', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/auth/link',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { email: 'toolong@example.com', password: 'a'.repeat(73) },
    });
    expect(response.statusCode).toBe(400);
  });

  it('rejects linking without a valid access token', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/auth/link',
      payload: { email: 'nope@example.com', password: 'password123' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('rejects linking an email already in use', async () => {
    const app = await makeApp();
    const first = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
    const second = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    await app.inject({
      method: 'POST',
      url: '/auth/link',
      headers: { authorization: `Bearer ${first.tokens.accessToken}` },
      payload: { email: 'taken@example.com', password: 'password123' },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/auth/link',
      headers: { authorization: `Bearer ${second.tokens.accessToken}` },
      payload: { email: 'taken@example.com', password: 'password456' },
    });
    expect(response.statusCode).toBe(409);
  });

  it('rejects login with the wrong password', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
    await app.inject({
      method: 'POST',
      url: '/auth/link',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { email: 'wrongpass@example.com', password: 'password123' },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'wrongpass@example.com', password: 'not-it-either' },
    });
    expect(response.statusCode).toBe(401);
  });
});

interface MeResponseBody {
  userId: string;
  publicId: string;
  email: string | null;
  name: string;
  avatarPresetId: number | null;
  avatarUrl: string | null;
  rankPoints: number;
  tier: string;
}

describe('GET /me', () => {
  it('returns the guest profile with zero rank points and no email', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<MeResponseBody>();
    expect(body.userId).toBe(guest.userId);
    expect(body.publicId).toBe(guest.publicId);
    expect(body.name).toBe(guest.name);
    expect(body.email).toBeNull();
    expect(body.rankPoints).toBe(0);
    expect(body.tier).toBe('Bronze');
  });

  it('reflects the linked email and derives the tier from rank points', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
    await app.inject({
      method: 'POST',
      url: '/auth/link',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { email: 'me-endpoint@example.com', password: 'password123' },
    });
    await prisma.user.update({ where: { id: guest.userId }, data: { rankPoints: 1500 } });

    const response = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
    });

    const body = response.json<MeResponseBody>();
    expect(body.email).toBe('me-endpoint@example.com');
    expect(body.rankPoints).toBe(1500);
    expect(body.tier).toBe('Gold');
  });

  it('rejects a request with no access token', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/me' });
    expect(response.statusCode).toBe(401);
  });

  it('rejects a well-formed but invalid access token', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: 'Bearer not-a-real-token' },
    });
    expect(response.statusCode).toBe(401);
  });
});

interface SearchResponseBody {
  results: { userId: string; publicId: string; name: string }[];
}

interface FriendRequestsResponseBody {
  requests: { friendshipId: string; fromUserId: string; fromPublicId: string; fromName: string }[];
}

interface FriendsListResponseBody {
  friends: { friendshipId: string; userId: string; publicId: string; name: string }[];
}

async function makeGuestWithName(
  app: Awaited<ReturnType<typeof makeApp>>,
  name: string,
): Promise<GuestSessionBody> {
  const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
  const response = await app.inject({
    method: 'POST',
    url: '/me/name',
    headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
    payload: { name },
  });
  expect(response.statusCode).toBe(200);
  return { ...guest, name };
}

describe('POST /me/name', () => {
  it('rejects a name another player has with 409 name-already-taken', async () => {
    const app = await makeApp();
    await makeGuestWithName(app, 'Taken Name');
    const bob = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/me/name',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { name: 'TAKEN name' },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'name-already-taken' });
  });

  it('returns the stored (normalized) name', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/me/name',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { name: '  Ali   Khan ' },
    });

    expect(response.json()).toEqual({ ok: true, name: 'Ali Khan' });
  });

  it('sets a valid display name', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/me/name',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { name: 'Alice' },
    });

    expect(response.statusCode).toBe(200);
    const me = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
    });
    expect(me.json<MeResponseBody>().name).toBe('Alice');
  });

  it('rejects an empty name with 400', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/me/name',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { name: '' },
    });

    expect(response.statusCode).toBe(400);
  });

  it('rejects a request with no access token', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'POST', url: '/me/name', payload: { name: 'Alice' } });
    expect(response.statusCode).toBe(401);
  });
});

describe('POST /me/email', () => {
  it('changes the email when the password matches', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
    await app.inject({
      method: 'POST',
      url: '/auth/link',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { email: 'original@example.com', password: 'password123' },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/me/email',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { newEmail: 'changed@example.com', password: 'password123' },
    });

    expect(response.statusCode).toBe(200);
    const me = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
    });
    expect(me.json<MeResponseBody>().email).toBe('changed@example.com');
  });

  it('rejects a wrong password with 403', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
    await app.inject({
      method: 'POST',
      url: '/auth/link',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { email: 'original@example.com', password: 'password123' },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/me/email',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { newEmail: 'changed@example.com', password: 'wrong-password' },
    });

    expect(response.statusCode).toBe(403);
  });

  it('rejects an invalid email with 400', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/me/email',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { newEmail: 'not-an-email', password: 'password123' },
    });

    expect(response.statusCode).toBe(400);
  });
});

describe('POST /me/avatar/preset', () => {
  it('sets a valid preset id', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/me/avatar/preset',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { presetId: 3 },
    });

    expect(response.statusCode).toBe(200);
    const me = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
    });
    expect(me.json<MeResponseBody>().avatarPresetId).toBe(3);
  });

  it('rejects an out-of-range preset id with 400', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/me/avatar/preset',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { presetId: 999 },
    });

    expect(response.statusCode).toBe(400);
  });
});

describe('POST /me/avatar/upload', () => {
  it('returns 503 when Storage is not configured', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const form = new FormData();
    form.append('file', new Blob([Buffer.from('fake-image')], { type: 'image/png' }), 'avatar.png');

    const response = await app.inject({
      method: 'POST',
      url: '/me/avatar/upload',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: form,
    });

    expect(response.statusCode).toBe(503);
  });
});

describe('GET /friends/search', () => {
  it('finds a player by name prefix', async () => {
    const app = await makeApp();
    await makeGuestWithName(app, 'searchable_bob');
    const alice = await makeGuestWithName(app, 'alice');

    const response = await app.inject({
      method: 'GET',
      url: '/friends/search?q=searchable',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });

    expect(response.statusCode).toBe(200);
    const { results } = response.json<SearchResponseBody>();
    expect(results).toHaveLength(1);
    expect(results[0]?.name).toBe('searchable_bob');
  });

  it('finds a player by their exact 10-digit publicId', async () => {
    const app = await makeApp();
    const bob = await makeGuestWithName(app, 'bob');
    const alice = await makeGuestWithName(app, 'alice');

    const response = await app.inject({
      method: 'GET',
      url: `/friends/search?q=${bob.publicId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });

    expect(response.statusCode).toBe(200);
    const { results } = response.json<SearchResponseBody>();
    expect(results.map((r) => [r.userId, r.publicId, r.name])).toEqual([[bob.userId, bob.publicId, 'bob']]);
  });

  it('rejects a missing query with 400', async () => {
    const app = await makeApp();
    const alice = await makeGuestWithName(app, 'alice');

    const response = await app.inject({
      method: 'GET',
      url: '/friends/search',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });

    expect(response.statusCode).toBe(400);
  });
});

describe('friend request lifecycle', () => {
  it('request -> accept makes both users appear in each other\'s friends list', async () => {
    const app = await makeApp();
    const alice = await makeGuestWithName(app, 'alice');
    const bob = await makeGuestWithName(app, 'bob');

    const sendResponse = await app.inject({
      method: 'POST',
      url: '/friends/request',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientPublicId: bob.publicId },
    });
    expect(sendResponse.statusCode).toBe(200);

    const incoming = await app.inject({
      method: 'GET',
      url: '/friends/requests',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const { requests } = incoming.json<FriendRequestsResponseBody>();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.fromName).toBe('alice');
    expect(requests[0]?.fromPublicId).toBe(alice.publicId);

    const acceptResponse = await app.inject({
      method: 'POST',
      url: `/friends/${requests[0]!.friendshipId}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(acceptResponse.statusCode).toBe(200);

    const aliceFriends = await app.inject({
      method: 'GET',
      url: '/friends',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(aliceFriends.json<FriendsListResponseBody>().friends.map((f) => [f.name, f.publicId])).toEqual([['bob', bob.publicId]]);
  });

  it('request -> reject leaves no friendship', async () => {
    const app = await makeApp();
    const alice = await makeGuestWithName(app, 'alice');
    const bob = await makeGuestWithName(app, 'bob');

    await app.inject({
      method: 'POST',
      url: '/friends/request',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientPublicId: bob.publicId },
    });
    const incoming = await app.inject({
      method: 'GET',
      url: '/friends/requests',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const { requests } = incoming.json<FriendRequestsResponseBody>();

    const rejectResponse = await app.inject({
      method: 'POST',
      url: `/friends/${requests[0]!.friendshipId}/reject`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(rejectResponse.statusCode).toBe(200);

    const bobFriends = await app.inject({
      method: 'GET',
      url: '/friends',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(bobFriends.json<FriendsListResponseBody>().friends).toEqual([]);
  });

  it('a request to an unknown publicId returns 404', async () => {
    const app = await makeApp();
    const alice = await makeGuestWithName(app, 'alice');

    const response = await app.inject({
      method: 'POST',
      url: '/friends/request',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientPublicId: '1000000000' },
    });

    expect(response.statusCode).toBe(404);
  });

  it('DELETE /friends/:id removes an accepted friendship', async () => {
    const app = await makeApp();
    const alice = await makeGuestWithName(app, 'alice');
    const bob = await makeGuestWithName(app, 'bob');
    await app.inject({
      method: 'POST',
      url: '/friends/request',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientPublicId: bob.publicId },
    });
    const incoming = await app.inject({
      method: 'GET',
      url: '/friends/requests',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const { requests } = incoming.json<FriendRequestsResponseBody>();
    await app.inject({
      method: 'POST',
      url: `/friends/${requests[0]!.friendshipId}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    const friendsList = await app.inject({
      method: 'GET',
      url: '/friends',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    const { friends } = friendsList.json<FriendsListResponseBody>();

    const deleteResponse = await app.inject({
      method: 'DELETE',
      url: `/friends/${friends[0]!.friendshipId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(deleteResponse.statusCode).toBe(200);

    const aliceFriendsAfter = await app.inject({
      method: 'GET',
      url: '/friends',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(aliceFriendsAfter.json<FriendsListResponseBody>().friends).toEqual([]);
  });

  it('a mutual pending request auto-accepts and notifies the original requester with byUserId', async () => {
    const notified: { userId: string; event: string; payload: unknown }[] = [];
    const banners: (PresenceNotification | undefined)[] = [];
    const presence: PresenceNotifier = {
      notifyUser: (userId, event, payload, notification) => {
        notified.push({ userId, event, payload });
        banners.push(notification);
      },
    };
    const app = await buildApp({ prisma, jwtSecrets, presence });
    const alice = await makeGuestWithName(app, 'alice');
    const bob = await makeGuestWithName(app, 'bob');

    await app.inject({
      method: 'POST',
      url: '/friends/request',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { recipientPublicId: bob.publicId },
    });
    notified.length = 0;

    const secondResponse = await app.inject({
      method: 'POST',
      url: '/friends/request',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { recipientPublicId: alice.publicId },
    });
    expect(secondResponse.statusCode).toBe(200);

    // alice is the original requester; bob's second call is what completed
    // the match, so alice gets told byUserId: bob's id - same shape the
    // explicit /friends/:id/accept path uses, per the README.
    expect(notified).toEqual([{ userId: alice.userId, event: 'friend:accepted', payload: { byUserId: bob.userId } }]);
    // A visible notification, so it shows even with alice's app closed.
    expect(banners.at(-1)).toEqual({ title: 'Friend request accepted', body: 'bob is now your friend' });
  });
});

describe('POST /me/fcm-token', () => {
  it('registers a device token for the caller', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/me/fcm-token',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { token: 'device-token-123' },
    });

    expect(response.statusCode).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: guest.userId } });
    expect(user.fcmToken).toBe('device-token-123');
  });

  it('overwrites a previously registered token (e.g. on Firebase token refresh)', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
    await app.inject({
      method: 'POST',
      url: '/me/fcm-token',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { token: 'old-token' },
    });

    await app.inject({
      method: 'POST',
      url: '/me/fcm-token',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: { token: 'new-token' },
    });

    const user = await prisma.user.findUniqueOrThrow({ where: { id: guest.userId } });
    expect(user.fcmToken).toBe('new-token');
  });

  it('rejects a malformed body', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'POST',
      url: '/me/fcm-token',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
      payload: {},
    });

    expect(response.statusCode).toBe(400);
  });

  it('rejects a request with no access token', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'POST', url: '/me/fcm-token', payload: { token: 'x' } });
    expect(response.statusCode).toBe(401);
  });
});

interface PointsHistoryResponseBody {
  matches: {
    gameId: string;
    mode: string;
    affectsRank: boolean;
    playerCount: number;
    position: number;
    pointsDelta: number;
    quitVoluntarily: boolean;
    startedAt: string;
    endedAt: string;
  }[];
}

async function makeFinishedGame(userId: string, options: { position: number; pointsDelta: number; endedAt: Date }): Promise<string> {
  const game = await prisma.game.create({
    data: { mode: 'quickplay', affectsRank: true, playerCount: 4, startedAt: options.endedAt, endedAt: options.endedAt },
  });
  await prisma.gameParticipant.create({
    data: { gameId: game.id, userId, seat: 0, position: options.position, pointsDelta: options.pointsDelta },
  });
  return game.id;
}

describe('GET /me/points-history', () => {
  it('returns the caller\'s own matches, most recent first', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
    await makeFinishedGame(guest.userId, { position: 1, pointsDelta: 30, endedAt: new Date('2026-01-01T00:00:00Z') });
    const newer = await makeFinishedGame(guest.userId, { position: 4, pointsDelta: -25, endedAt: new Date('2026-01-02T00:00:00Z') });

    const response = await app.inject({
      method: 'GET',
      url: '/me/points-history',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
    });

    expect(response.statusCode).toBe(200);
    const { matches } = response.json<PointsHistoryResponseBody>();
    expect(matches).toHaveLength(2);
    expect(matches[0]?.gameId).toBe(newer);
    expect(matches[0]?.pointsDelta).toBe(-25);
  });

  it('does not include another player\'s matches', async () => {
    const app = await makeApp();
    const alice = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
    const bob = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));
    await makeFinishedGame(bob.userId, { position: 1, pointsDelta: 30, endedAt: new Date() });

    const response = await app.inject({
      method: 'GET',
      url: '/me/points-history',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });

    expect(response.json<PointsHistoryResponseBody>().matches).toEqual([]);
  });

  it('rejects a malformed `before` query param with 400', async () => {
    const app = await makeApp();
    const guest = asGuestSession(await app.inject({ method: 'POST', url: '/auth/guest' }));

    const response = await app.inject({
      method: 'GET',
      url: '/me/points-history?before=not-a-date',
      headers: { authorization: `Bearer ${guest.tokens.accessToken}` },
    });

    expect(response.statusCode).toBe(400);
  });

  it('rejects a request with no access token', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/me/points-history' });
    expect(response.statusCode).toBe(401);
  });
});

interface MessageBody {
  id: string;
  senderId: string;
  recipientId: string;
  text: string;
  sentAt: string;
  readAt: string | null;
}

interface SendMessageResponseBody {
  message: MessageBody;
}

interface MessagesListResponseBody {
  messages: MessageBody[];
}

interface ConversationsResponseBody {
  conversations: {
    friendshipId: string;
    userId: string;
    publicId: string;
    name: string;
    lastMessage: { text: string; sentAt: string; fromMe: boolean } | null;
    unreadCount: number;
  }[];
}

async function makeFriendedPair(
  app: Awaited<ReturnType<typeof makeApp>>,
): Promise<{ alice: GuestSessionBody; bob: GuestSessionBody }> {
  const alice = await makeGuestWithName(app, 'alice');
  const bob = await makeGuestWithName(app, 'bob');
  await app.inject({
    method: 'POST',
    url: '/friends/request',
    headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    payload: { recipientPublicId: bob.publicId },
  });
  const incoming = await app.inject({
    method: 'GET',
    url: '/friends/requests',
    headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
  });
  const { requests } = incoming.json<FriendRequestsResponseBody>();
  await app.inject({
    method: 'POST',
    url: `/friends/${requests[0]!.friendshipId}/accept`,
    headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
  });
  return { alice, bob };
}

describe('direct messages', () => {
  it('sends a message and returns it in GET /dm/:userId, oldest first', async () => {
    const app = await makeApp();
    const { alice, bob } = await makeFriendedPair(app);

    const sendResponse = await app.inject({
      method: 'POST',
      url: `/dm/${bob.userId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { text: 'hey bob' },
    });
    expect(sendResponse.statusCode).toBe(200);
    expect(sendResponse.json<SendMessageResponseBody>().message.text).toBe('hey bob');

    const historyResponse = await app.inject({
      method: 'GET',
      url: `/dm/${alice.userId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    expect(historyResponse.json<MessagesListResponseBody>().messages.map((m) => m.text)).toEqual(['hey bob']);
  });

  it('notifies the recipient via presence with the message payload and a visible push notification', async () => {
    const notified: { userId: string; event: string; payload: unknown; notification: PresenceNotification | undefined }[] = [];
    const presence: PresenceNotifier = {
      notifyUser: (userId, event, payload, notification) => notified.push({ userId, event, payload, notification }),
    };
    const app = await buildApp({ prisma, jwtSecrets, presence });
    const { alice, bob } = await makeFriendedPair(app);
    notified.length = 0;

    await app.inject({
      method: 'POST',
      url: `/dm/${bob.userId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { text: 'hey bob' },
    });

    expect(notified).toHaveLength(1);
    expect(notified[0]?.userId).toBe(bob.userId);
    expect(notified[0]?.event).toBe('dm:message');
    expect((notified[0]?.payload as MessageBody).text).toBe('hey bob');
    // Unlike friend:accepted etc. (data-only, silent), dm:message passes a
    // real notification - see push.ts's docstring on why a fully closed
    // app needs this instead of the default data-only payload.
    expect(notified[0]?.notification).toEqual({ title: 'alice', body: 'hey bob' });
  });

  it('truncates a long message in the push notification preview', async () => {
    const notified: { notification: PresenceNotification | undefined }[] = [];
    const presence: PresenceNotifier = {
      notifyUser: (_userId, _event, _payload, notification) => notified.push({ notification }),
    };
    const app = await buildApp({ prisma, jwtSecrets, presence });
    const { alice, bob } = await makeFriendedPair(app);
    notified.length = 0;

    const longText = 'a'.repeat(150);
    await app.inject({
      method: 'POST',
      url: `/dm/${bob.userId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { text: longText },
    });

    expect(notified[0]?.notification?.body).toBe(`${'a'.repeat(100)}…`);
  });

  it('refuses a message to a non-friend with 403', async () => {
    const app = await makeApp();
    const alice = await makeGuestWithName(app, 'alice');
    const bob = await makeGuestWithName(app, 'bob');

    const response = await app.inject({
      method: 'POST',
      url: `/dm/${bob.userId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { text: 'hey bob' },
    });

    expect(response.statusCode).toBe(403);
  });

  it('rejects an empty body with 400', async () => {
    const app = await makeApp();
    const { alice, bob } = await makeFriendedPair(app);

    const response = await app.inject({
      method: 'POST',
      url: `/dm/${bob.userId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: {},
    });

    expect(response.statusCode).toBe(400);
  });

  it('rejects a request with no access token', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'POST', url: '/dm/someone', payload: { text: 'hey' } });
    expect(response.statusCode).toBe(401);
  });

  it('GET /dm/conversations lists an accepted friend with their last message and unread count', async () => {
    const app = await makeApp();
    const { alice, bob } = await makeFriendedPair(app);
    await app.inject({
      method: 'POST',
      url: `/dm/${alice.userId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { text: 'hi alice' },
    });

    const response = await app.inject({
      method: 'GET',
      url: '/dm/conversations',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });

    expect(response.statusCode).toBe(200);
    const { conversations } = response.json<ConversationsResponseBody>();
    expect(conversations).toHaveLength(1);
    expect(conversations[0]?.name).toBe('bob');
    expect(conversations[0]?.lastMessage?.text).toBe('hi alice');
    expect(conversations[0]?.lastMessage?.fromMe).toBe(false);
    expect(conversations[0]?.unreadCount).toBe(1);
  });

  it('POST /dm/:userId/read clears the unread count and notifies the sender with dm:read', async () => {
    const notified: { userId: string; event: string; payload: unknown }[] = [];
    const presence: PresenceNotifier = {
      notifyUser: (userId, event, payload) => notified.push({ userId, event, payload }),
    };
    const app = await buildApp({ prisma, jwtSecrets, presence });
    const { alice, bob } = await makeFriendedPair(app);
    await app.inject({
      method: 'POST',
      url: `/dm/${alice.userId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { text: 'hi alice' },
    });
    notified.length = 0;

    const readResponse = await app.inject({
      method: 'POST',
      url: `/dm/${bob.userId}/read`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(readResponse.statusCode).toBe(200);
    expect(notified).toEqual([{ userId: bob.userId, event: 'dm:read', payload: { byUserId: alice.userId } }]);

    const conversationsResponse = await app.inject({
      method: 'GET',
      url: '/dm/conversations',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    expect(conversationsResponse.json<ConversationsResponseBody>().conversations[0]?.unreadCount).toBe(0);
  });

  it('does not notify dm:read when there was nothing unread', async () => {
    const notified: { userId: string; event: string; payload: unknown }[] = [];
    const presence: PresenceNotifier = {
      notifyUser: (userId, event, payload) => notified.push({ userId, event, payload }),
    };
    const app = await buildApp({ prisma, jwtSecrets, presence });
    const { alice, bob } = await makeFriendedPair(app);
    notified.length = 0;

    const readResponse = await app.inject({
      method: 'POST',
      url: `/dm/${bob.userId}/read`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });

    expect(readResponse.statusCode).toBe(200);
    expect(notified).toEqual([]);
  });
});
