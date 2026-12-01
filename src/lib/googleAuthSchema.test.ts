import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, mock, test } from 'node:test';
import type { Request, Response } from 'express';
import { prisma } from './prisma';
import { env } from '../config/env';
import { googleLogin } from '../controllers/authController';

const createdUserIds: string[] = [];
const originalGoogleClientId = env.googleClientId;
const originalFetch = globalThis.fetch;

afterEach(async () => {
  env.googleClientId = originalGoogleClientId;
  globalThis.fetch = originalFetch;
  mock.restoreAll();
  for (const id of createdUserIds.splice(0)) {
    await prisma.user.deleteMany({ where: { id } }).catch(() => {});
  }
});

after(() => prisma.$disconnect());

test('googleLogin queries and creates a Google user cleanly against live PostgreSQL schema', async () => {
  const testClientId = env.googleClientId || 'test-google-client-id.apps.googleusercontent.com';
  env.googleClientId = testClientId;

  const googleId = `google-sub-${randomUUID()}`;
  const email = `google-login-${randomUUID()}@example.test`;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/tokeninfo')) {
      return new Response(
        JSON.stringify({ aud: testClientId, sub: googleId, expires_in: '3600' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/userinfo')) {
      return new Response(
        JSON.stringify({
          sub: googleId,
          email,
          email_verified: true,
          name: 'Google Test User',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL in googleLogin test: ${url}`);
  }) as typeof fetch;

  let statusCode = 200;
  let payload: unknown = null;
  const req = { body: { accessToken: 'mock-access-token' } } as Request;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(data: unknown) {
      payload = data;
      return this;
    },
  } as unknown as Response;

  await googleLogin(req, res);

  assert.equal(statusCode, 201);
  const body = payload as { success: boolean; data: { user: { id: string; email: string }; token: string } };
  assert.equal(body.success, true);
  assert.equal(body.data.user.email, email);
  assert.ok(body.data.token);

  createdUserIds.push(body.data.user.id);
});
