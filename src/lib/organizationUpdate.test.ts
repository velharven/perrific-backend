import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import type { Request, Response } from 'express';
import { updateOrganization } from '../controllers/organizationController';
import { prisma } from './prisma';

after(() => prisma.$disconnect());

function createMockRes() {
  let statusCode = 200;
  let body: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(data: unknown) {
      body = data;
      return res;
    },
  } as unknown as Response;

  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body as { success?: boolean; message?: string; data?: Record<string, unknown> } | null;
    },
  };
}

function makeReq(userId: string, params: Record<string, string>, body?: unknown): Request {
  return { userId, params, body } as unknown as Request;
}

test('updateOrganization supports nullable description and avatarUrl for admin only', async () => {
  const tag = randomUUID().replace(/-/g, '').slice(0, 10).toLowerCase();
  const admin = await prisma.user.create({
    data: {
      email: `org-upd-adm-${tag}@example.test`,
      name: 'Org Update Admin',
    },
  });
  const member = await prisma.user.create({
    data: {
      email: `org-upd-mem-${tag}@example.test`,
      name: 'Org Update Member',
    },
  });

  const org = await prisma.organization.create({
    data: {
      name: `Org Update ${tag}`,
      description: 'Deskripsi awal',
      createdById: admin.id,
      members: {
        create: [
          { userId: admin.id, role: 'ADMIN' },
          { userId: member.id, role: 'MEMBER' },
        ],
      },
    },
  });

  try {
    // 1. Non-admin member cannot update
    const forbiddenRes = createMockRes();
    await updateOrganization(
      makeReq(member.id, { id: org.id }, { name: 'Diubah Member' }),
      forbiddenRes.res,
    );
    assert.equal(forbiddenRes.statusCode, 403);

    // 2. Invalid avatarUrl returns 422
    const invalidAvatarRes = createMockRes();
    await updateOrganization(
      makeReq(admin.id, { id: org.id }, { avatarUrl: 'javascript:alert(1)' }),
      invalidAvatarRes.res,
    );
    assert.equal(invalidAvatarRes.statusCode, 422);

    // 3. Admin can update name, avatarUrl, and clear description to null
    const okRes = createMockRes();
    await updateOrganization(
      makeReq(admin.id, { id: org.id }, {
        name: `Org Updated ${tag}`,
        description: null,
        avatarUrl: 'data:image/png;base64,AAAA',
      }),
      okRes.res,
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body?.data?.name, `Org Updated ${tag}`);
    assert.equal(okRes.body?.data?.description, null);
    assert.equal(okRes.body?.data?.avatarUrl, 'data:image/png;base64,AAAA');

    // 4. Admin can clear avatarUrl to null
    const clearAvatarRes = createMockRes();
    await updateOrganization(
      makeReq(admin.id, { id: org.id }, { avatarUrl: null }),
      clearAvatarRes.res,
    );
    assert.equal(clearAvatarRes.statusCode, 200);
    assert.equal(clearAvatarRes.body?.data?.avatarUrl, null);
  } finally {
    await prisma.organization.deleteMany({ where: { id: org.id } });
    await prisma.user.deleteMany({ where: { id: { in: [admin.id, member.id] } } });
  }
});
