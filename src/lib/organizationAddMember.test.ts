import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import type { Request, Response } from 'express';
import {
  addMember,
  createOrganization,
  getOrganization,
  listMyOrganizations,
} from '../controllers/organizationController';
import { prisma } from './prisma';
import {
  findUserByMemberIdentifier,
  findUserByParsedIdentifier,
  parseMemberIdentifier,
  type MemberLookupClient,
} from './organizationMember';

after(() => prisma.$disconnect());

test('parseMemberIdentifier parses valid email and rejects malformed email', () => {
  const valid = parseMemberIdentifier('  Budi.Santoso@Example.COM  ');
  assert.deepEqual(valid, { ok: true, kind: 'email', value: 'Budi.Santoso@Example.COM' });

  const invalid = parseMemberIdentifier('budi@');
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.message, 'Format email tidak valid');
  }
});

test('parseMemberIdentifier parses plain and @-prefixed usernames in lowercase', () => {
  const plain = parseMemberIdentifier('  Budi_Purrific.1  ');
  assert.deepEqual(plain, { ok: true, kind: 'username', value: 'budi_purrific.1' });

  const withAt = parseMemberIdentifier('  @Dewi.Backend  ');
  assert.deepEqual(withAt, { ok: true, kind: 'username', value: 'dewi.backend' });
});

test('parseMemberIdentifier rejects empty input and invalid usernames', () => {
  const empty = parseMemberIdentifier('   ');
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.equal(empty.message, 'Email atau username wajib diisi');
  }

  const atOnly = parseMemberIdentifier('@');
  assert.equal(atOnly.ok, false);

  const tooShort = parseMemberIdentifier('@ab');
  assert.equal(tooShort.ok, false);
  if (!tooShort.ok) {
    assert.equal(
      tooShort.message,
      'Username harus 3–30 karakter (huruf kecil, angka, titik, atau underscore)',
    );
  }

  const exact3 = parseMemberIdentifier('@abc');
  assert.deepEqual(exact3, { ok: true, kind: 'username', value: 'abc' });

  const exact30 = parseMemberIdentifier(`@${'a'.repeat(30)}`);
  assert.deepEqual(exact30, { ok: true, kind: 'username', value: 'a'.repeat(30) });

  const tooLong = parseMemberIdentifier('a'.repeat(31));
  assert.equal(tooLong.ok, false);

  const invalidChars = parseMemberIdentifier('budi santoso');
  assert.equal(invalidChars.ok, false);

  const atPrefixedEmailLike = parseMemberIdentifier('@budi@example.com');
  assert.equal(atPrefixedEmailLike.ok, false);
});

test('findUserByMemberIdentifier dispatches email insensitive and username lookups', async () => {
  let seenEmailArgs: unknown = null;
  let seenUsernameArgs: unknown = null;

  interface FakeUser {
    id: string;
    email: string;
    username: string | null;
  }

  const fakeClient: MemberLookupClient<FakeUser> = {
    user: {
      async findFirst(args) {
        seenEmailArgs = args;
        return { id: 'u-email', email: 'budi@example.com', username: null };
      },
      async findUnique(args) {
        seenUsernameArgs = args;
        return { id: 'u-user', email: 'budi.dev@example.com', username: 'budi.dev' };
      },
    },
  };

  const byEmail = await findUserByMemberIdentifier('Budi@Example.com', fakeClient);
  assert.equal(byEmail.ok, true);
  if (byEmail.ok) {
    assert.equal(byEmail.kind, 'email');
    assert.equal(byEmail.user?.id, 'u-email');
  }
  assert.deepEqual(seenEmailArgs, {
    where: { email: { equals: 'Budi@Example.com', mode: 'insensitive' } },
  });
  assert.equal(seenUsernameArgs, null);

  seenEmailArgs = null;
  const byUsername = await findUserByMemberIdentifier('@Budi.Dev', fakeClient);
  assert.equal(byUsername.ok, true);
  if (byUsername.ok) {
    assert.equal(byUsername.kind, 'username');
    assert.equal(byUsername.user?.id, 'u-user');
  }
  assert.deepEqual(seenUsernameArgs, {
    where: { username: 'budi.dev' },
  });
  assert.equal(seenEmailArgs, null);
});

test('findUserByMemberIdentifier skips query on invalid input and returns null on missing user', async () => {
  let queryCalled = false;

  const fakeClient: MemberLookupClient<{ id: string }> = {
    user: {
      async findFirst() {
        queryCalled = true;
        return null;
      },
      async findUnique() {
        queryCalled = true;
        return null;
      },
    },
  };

  const invalidResult = await findUserByMemberIdentifier('  ', fakeClient);
  assert.deepEqual(invalidResult, { ok: false, message: 'Email atau username wajib diisi' });
  assert.equal(queryCalled, false);

  const missingUser = await findUserByMemberIdentifier('@missing.user', fakeClient);
  assert.deepEqual(missingUser, { ok: true, kind: 'username', user: null });
  assert.equal(queryCalled, true);

  queryCalled = false;
  const missingEmail = await findUserByMemberIdentifier('missing@example.com', fakeClient);
  assert.deepEqual(missingEmail, { ok: true, kind: 'email', user: null });
  assert.equal(queryCalled, true);
});

test('findUserByParsedIdentifier queries email or username directly without re-parsing', async () => {
  let seenEmailArgs: unknown = null;
  let seenUsernameArgs: unknown = null;

  const fakeClient: MemberLookupClient<{ id: string }> = {
    user: {
      async findFirst(args) {
        seenEmailArgs = args;
        return { id: 'u-email' };
      },
      async findUnique(args) {
        seenUsernameArgs = args;
        return { id: 'u-user' };
      },
    },
  };

  const emailUser = await findUserByParsedIdentifier(
    { ok: true, kind: 'email', value: 'Admin@Example.COM' },
    fakeClient,
  );
  assert.deepEqual(emailUser, { id: 'u-email' });
  assert.deepEqual(seenEmailArgs, {
    where: { email: { equals: 'Admin@Example.COM', mode: 'insensitive' } },
  });
  assert.equal(seenUsernameArgs, null);

  seenEmailArgs = null;
  const usernameUser = await findUserByParsedIdentifier(
    { ok: true, kind: 'username', value: 'admin.user' },
    fakeClient,
  );
  assert.deepEqual(usernameUser, { id: 'u-user' });
  assert.deepEqual(seenUsernameArgs, { where: { username: 'admin.user' } });
  assert.equal(seenEmailArgs, null);
});

interface OrgMemberUserDto {
  id: string;
  name: string;
  email: string;
  username: string | null;
  avatarUrl: string | null;
}

interface OrgMemberDto {
  id: string;
  role: string;
  user: OrgMemberUserDto;
}

interface OrganizationDto {
  id: string;
  name: string;
  members: OrgMemberDto[];
}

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
      return body as { success?: boolean; message?: string; data?: unknown } | null;
    },
  };
}

function makeReq(userId: string, params: Record<string, string>, body?: unknown): Request {
  return { userId, params, body } as unknown as Request;
}

function uniqueTag() {
  return randomUUID().replace(/-/g, '').slice(0, 10).toLowerCase();
}

test('addMember adds members by identifier, @username, username, username: null by email, and legacy email/username', async () => {
  const tag = uniqueTag();
  const admin = await prisma.user.create({
    data: {
      email: `org-admin-${tag}@example.test`,
      username: `adm_${tag}`,
      name: 'Org Admin',
    },
  });
  const emailUser = await prisma.user.create({
    data: {
      email: `alice-${tag}@example.test`,
      username: `alice_${tag}`,
      name: 'Alice Email',
    },
  });
  const atUser = await prisma.user.create({
    data: {
      email: `bob-${tag}@example.test`,
      username: `bob_${tag}`,
      name: 'Bob AtHandle',
    },
  });
  const plainUser = await prisma.user.create({
    data: {
      email: `carol-${tag}@example.test`,
      username: `carol.${tag}`,
      name: 'Carol Plain',
    },
  });
  const legacyEmailUser = await prisma.user.create({
    data: {
      email: `dave-${tag}@example.test`,
      username: `dave_${tag}`,
      name: 'Dave LegacyEmail',
    },
  });
  const legacyUsernameUser = await prisma.user.create({
    data: {
      email: `erin-${tag}@example.test`,
      username: `erin_${tag}`,
      name: 'Erin LegacyUsername',
    },
  });
  const legacyAtUsernameUser = await prisma.user.create({
    data: {
      email: `frank-${tag}@example.test`,
      username: `frank_${tag}`,
      name: 'Frank LegacyAtUsername',
    },
  });
  const noUsernameUser = await prisma.user.create({
    data: {
      email: `grace-${tag}@example.test`,
      username: null,
      name: 'Grace NoUsername',
    },
  });

  const org = await prisma.organization.create({
    data: {
      name: `Org AddMember ${tag}`,
      createdById: admin.id,
      members: { create: [{ userId: admin.id, role: 'ADMIN' }] },
    },
  });

  const userIds = [
    admin.id,
    emailUser.id,
    atUser.id,
    plainUser.id,
    legacyEmailUser.id,
    legacyUsernameUser.id,
    legacyAtUsernameUser.id,
    noUsernameUser.id,
  ];

  try {
    // 1. { identifier } email (case-insensitive)
    const byEmailRes = createMockRes();
    await addMember(
      makeReq(admin.id, { id: org.id }, { identifier: emailUser.email.toUpperCase() }),
      byEmailRes.res,
    );
    assert.equal(byEmailRes.statusCode, 201);
    const emailMember = byEmailRes.body?.data as OrgMemberDto;
    assert.equal(emailMember.role, 'MEMBER');
    assert.equal(emailMember.user.id, emailUser.id);
    assert.equal(emailMember.user.username, emailUser.username);

    // 1b. { identifier } email for user with username: null
    const noUsernameRes = createMockRes();
    await addMember(
      makeReq(admin.id, { id: org.id }, { identifier: noUsernameUser.email }),
      noUsernameRes.res,
    );
    assert.equal(noUsernameRes.statusCode, 201);
    const noUsernameMember = noUsernameRes.body?.data as OrgMemberDto;
    assert.equal(noUsernameMember.role, 'MEMBER');
    assert.equal(noUsernameMember.user.id, noUsernameUser.id);
    assert.equal(noUsernameMember.user.username, null);

    // 2a. { identifier } @username (mixed case)
    const byAtRes = createMockRes();
    await addMember(
      makeReq(admin.id, { id: org.id }, { identifier: `@${atUser.username!.toUpperCase()}` }),
      byAtRes.res,
    );
    assert.equal(byAtRes.statusCode, 201);
    const atMember = byAtRes.body?.data as OrgMemberDto;
    assert.equal(atMember.role, 'MEMBER');
    assert.equal(atMember.user.id, atUser.id);
    assert.equal(atMember.user.username, atUser.username);

    // 2b. { identifier } plain username
    const byPlainRes = createMockRes();
    await addMember(
      makeReq(admin.id, { id: org.id }, { identifier: plainUser.username }),
      byPlainRes.res,
    );
    assert.equal(byPlainRes.statusCode, 201);
    const plainMember = byPlainRes.body?.data as OrgMemberDto;
    assert.equal(plainMember.role, 'MEMBER');
    assert.equal(plainMember.user.id, plainUser.id);
    assert.equal(plainMember.user.username, plainUser.username);

    // 3a. Backward compatibility: { email }
    const legacyEmailRes = createMockRes();
    await addMember(
      makeReq(admin.id, { id: org.id }, { email: legacyEmailUser.email }),
      legacyEmailRes.res,
    );
    assert.equal(legacyEmailRes.statusCode, 201);
    const legEmailMember = legacyEmailRes.body?.data as OrgMemberDto;
    assert.equal(legEmailMember.role, 'MEMBER');
    assert.equal(legEmailMember.user.id, legacyEmailUser.id);
    assert.equal(legEmailMember.user.username, legacyEmailUser.username);

    // 3b. Backward compatibility: { username } without and with leading @
    const legacyUserRes = createMockRes();
    await addMember(
      makeReq(admin.id, { id: org.id }, { username: legacyUsernameUser.username }),
      legacyUserRes.res,
    );
    assert.equal(legacyUserRes.statusCode, 201);
    const legUserMember = legacyUserRes.body?.data as OrgMemberDto;
    assert.equal(legUserMember.role, 'MEMBER');
    assert.equal(legUserMember.user.id, legacyUsernameUser.id);
    assert.equal(legUserMember.user.username, legacyUsernameUser.username);

    const legacyAtUserRes = createMockRes();
    await addMember(
      makeReq(admin.id, { id: org.id }, { username: `@${legacyAtUsernameUser.username}` }),
      legacyAtUserRes.res,
    );
    assert.equal(legacyAtUserRes.statusCode, 201);
    const legAtUserMember = legacyAtUserRes.body?.data as OrgMemberDto;
    assert.equal(legAtUserMember.role, 'MEMBER');
    assert.equal(legAtUserMember.user.id, legacyAtUsernameUser.id);
    assert.equal(legAtUserMember.user.username, legacyAtUsernameUser.username);
  } finally {
    await prisma.organization.deleteMany({ where: { id: org.id } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  }
});

test('addMember enforces admin role (403), duplicate (409), not found (404), and format (422)', async () => {
  const tag = uniqueTag();
  const admin = await prisma.user.create({
    data: {
      email: `adm2-${tag}@example.test`,
      username: `adm2_${tag}`,
      name: 'Org Admin 2',
    },
  });
  const member = await prisma.user.create({
    data: {
      email: `mem2-${tag}@example.test`,
      username: `mem2_${tag}`,
      name: 'Existing Member',
    },
  });
  const candidate = await prisma.user.create({
    data: {
      email: `cand2-${tag}@example.test`,
      username: `cand2_${tag}`,
      name: 'Candidate User',
    },
  });

  const org = await prisma.organization.create({
    data: {
      name: `Org Errors ${tag}`,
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
    // 4. Non-admin -> 403
    const nonAdminRes = createMockRes();
    await addMember(
      makeReq(member.id, { id: org.id }, { identifier: candidate.email }),
      nonAdminRes.res,
    );
    assert.equal(nonAdminRes.statusCode, 403);
    assert.equal(nonAdminRes.body?.message, 'Hanya admin organisasi yang dapat menambah anggota');

    // 5. Duplicate member -> 409
    const dupRes = createMockRes();
    await addMember(makeReq(admin.id, { id: org.id }, { identifier: member.username }), dupRes.res);
    assert.equal(dupRes.statusCode, 409);
    assert.equal(dupRes.body?.message, 'Pengguna sudah menjadi anggota organisasi');

    // 6a. Unknown email -> 404
    const missingEmailRes = createMockRes();
    await addMember(
      makeReq(admin.id, { id: org.id }, { identifier: `missing-${tag}@example.test` }),
      missingEmailRes.res,
    );
    assert.equal(missingEmailRes.statusCode, 404);
    assert.equal(missingEmailRes.body?.message, 'Pengguna dengan email tersebut tidak ditemukan');

    // 6b. Unknown username -> 404
    const missingUserRes = createMockRes();
    await addMember(
      makeReq(admin.id, { id: org.id }, { identifier: `@missing_${tag}` }),
      missingUserRes.res,
    );
    assert.equal(missingUserRes.statusCode, 404);
    assert.equal(missingUserRes.body?.message, 'Pengguna dengan username tersebut tidak ditemukan');

    // 7. Invalid format -> 422
    const invalidRes = createMockRes();
    await addMember(makeReq(admin.id, { id: org.id }, { identifier: 'bad@' }), invalidRes.res);
    assert.equal(invalidRes.statusCode, 422);
    assert.equal(invalidRes.body?.success, false);

    // 7b. Legacy { email } must reject non-email strings as 422 instead of username lookup
    for (const badEmail of ['not-an-email', `@${candidate.username}`, candidate.username!]) {
      const legacyInvalidRes = createMockRes();
      await addMember(makeReq(admin.id, { id: org.id }, { email: badEmail }), legacyInvalidRes.res);
      assert.equal(legacyInvalidRes.statusCode, 422);
      assert.equal(legacyInvalidRes.body?.success, false);
      assert.equal(legacyInvalidRes.body?.message, 'Format email tidak valid');
    }

    // 7c. Legacy { username } must reject bare @ or email-like strings as 422 instead of email lookup
    for (const badUsername of ['@', 'bad@user.com', candidate.email]) {
      const legacyInvalidUserRes = createMockRes();
      await addMember(
        makeReq(admin.id, { id: org.id }, { username: badUsername }),
        legacyInvalidUserRes.res,
      );
      assert.equal(legacyInvalidUserRes.statusCode, 422);
      assert.equal(legacyInvalidUserRes.body?.success, false);
      assert.equal(
        legacyInvalidUserRes.body?.message,
        'Username harus 3–30 karakter (huruf kecil, angka, titik, atau underscore)',
      );
    }
  } finally {
    await prisma.organization.deleteMany({ where: { id: org.id } });
    await prisma.user.deleteMany({
      where: { id: { in: [admin.id, member.id, candidate.id] } },
    });
  }
});

test('getOrganization, listMyOrganizations, and createOrganization return username on members[].user', async () => {
  const tag = uniqueTag();
  const admin = await prisma.user.create({
    data: {
      email: `adm3-${tag}@example.test`,
      username: `adm3_${tag}`,
      name: 'Org Admin 3',
    },
  });
  const member = await prisma.user.create({
    data: {
      email: `mem3-${tag}@example.test`,
      username: `mem3_${tag}`,
      name: 'Org Member 3',
    },
  });

  const org = await prisma.organization.create({
    data: {
      name: `Org Select ${tag}`,
      createdById: admin.id,
      members: {
        create: [
          { userId: admin.id, role: 'ADMIN' },
          { userId: member.id, role: 'MEMBER' },
        ],
      },
    },
  });
  const orgIdsToCleanup = [org.id];

  try {
    // 8. getOrganization includes username on members[].user
    const getRes = createMockRes();
    await getOrganization(makeReq(admin.id, { id: org.id }), getRes.res);
    assert.equal(getRes.statusCode, 200);
    const fetchedOrg = getRes.body?.data as OrganizationDto;
    assert.deepEqual(
      fetchedOrg.members.map((m) => m.user.username),
      [admin.username, member.username],
    );

    // listMyOrganizations includes username on members[].user
    const listRes = createMockRes();
    await listMyOrganizations(makeReq(admin.id, {}), listRes.res);
    assert.equal(listRes.statusCode, 200);
    const orgList = listRes.body?.data as OrganizationDto[];
    const listedOrg = orgList.find((o) => o.id === org.id);
    assert.ok(listedOrg);
    assert.deepEqual(
      listedOrg.members.map((m) => m.user.username).sort(),
      [admin.username, member.username].sort(),
    );

    // createOrganization includes username on members[].user
    const createRes = createMockRes();
    await createOrganization(makeReq(admin.id, {}, { name: `Created Org ${tag}` }), createRes.res);
    assert.equal(createRes.statusCode, 201);
    const createdOrg = createRes.body?.data as OrganizationDto;
    orgIdsToCleanup.push(createdOrg.id);
    assert.equal(createdOrg.members[0]?.user.username, admin.username);
  } finally {
    await prisma.organization.deleteMany({ where: { id: { in: orgIdsToCleanup } } });
    await prisma.user.deleteMany({ where: { id: { in: [admin.id, member.id] } } });
  }
});
