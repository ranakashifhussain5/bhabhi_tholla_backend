import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { prisma } from './db/client.js';
import { resetDb } from './db/testHelpers.js';

interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

interface GuestSessionBody {
  userId: string;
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
  email: string | null;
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
