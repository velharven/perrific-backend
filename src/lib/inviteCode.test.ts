import 'dotenv/config';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import {
  randomInviteCode,
  encryptInviteCode,
  decryptInviteCode,
  decryptEncryptedInviteCode,
} from './inviteCode';
import { prisma } from './prisma';
import {
  createTeam,
  getTeam,
  joinTeam,
  listMyTeams,
  updateInvite,
  updateTeam,
} from '../controllers/teamController';
import { getProject } from '../controllers/projectController';
import {
  connectTeam,
  getOrganization,
  sendTaskToProject,
} from '../controllers/organizationController';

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
      return body as { success?: boolean; message?: string; data?: any } | null;
    },
  };
}

function makeReq(userId: string, params: Record<string, string> = {}, body?: unknown): Request {
  return { userId, params, body } as unknown as Request;
}

test('randomInviteCode generates uppercase alphanumeric codes of specified length', () => {
  const code = randomInviteCode(12);
  assert.equal(code.length, 12);
  assert.match(code, /^[A-Z2-9]+$/);
});

test('encryptInviteCode and decryptInviteCode round-trip correctly', () => {
  const code = 'ABCDEF234567';
  const token = encryptInviteCode(code);

  assert.notEqual(token, code);
  // Ensure token is URL-safe base64url without +, /, or =
  assert.match(token, /^[A-Za-z0-9_-]+$/);

  const decrypted = decryptInviteCode(token);
  assert.equal(decrypted, code);
});

test('decryptEncryptedInviteCode decrypts valid encrypted tokens and trims whitespace', () => {
  const code = 'ABCDEF234567';
  const token = encryptInviteCode(code);

  assert.equal(decryptEncryptedInviteCode(token), code);
  assert.equal(decryptEncryptedInviteCode(`  ${token}\n`), code);
});

test('decryptEncryptedInviteCode rejects plain unencrypted codes and malformed tokens by returning null', () => {
  assert.equal(decryptEncryptedInviteCode('ABCDEF123456'), null);
  assert.equal(decryptEncryptedInviteCode('TESTCODE'), null);
  assert.equal(decryptEncryptedInviteCode(''), null);
  assert.equal(decryptEncryptedInviteCode('   '), null);
  assert.equal(decryptEncryptedInviteCode('invalid-base64url-!!@@##'), null);

  const randomB64 = Buffer.from('hello-world-not-encrypted').toString('base64url');
  assert.equal(decryptEncryptedInviteCode(randomB64), null);

  const malformedV1 = Buffer.from('v1:short:bad').toString('base64url');
  assert.equal(decryptEncryptedInviteCode(malformedV1), null);

  const validToken = encryptInviteCode('ABCDEF234567');
  const raw = Buffer.from(validToken, 'base64url').toString('utf8');
  const parts = raw.split(':');

  const tamperedCipher = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, -2)}${parts[3].endsWith('00') ? 'ff' : '00'}`;
  assert.equal(decryptEncryptedInviteCode(Buffer.from(tamperedCipher, 'utf8').toString('base64url')), null);

  const tamperedTag = `${parts[0]}:${parts[1]}:${parts[2].slice(0, -2)}${parts[2].endsWith('00') ? 'ff' : '00'}:${parts[3]}`;
  assert.equal(decryptEncryptedInviteCode(Buffer.from(tamperedTag, 'utf8').toString('base64url')), null);

  assert.equal(decryptEncryptedInviteCode(`${validToken}!!`), null);
});

test('decryptInviteCode handles malformed tokens without throwing uncaught exceptions', () => {
  assert.equal(decryptInviteCode(''), '');
  assert.equal(decryptInviteCode('invalid-base64url-!!@@##'), 'invalid-base64url-!!@@##');
  // Random base64url that is not v1 format
  const randomB64 = Buffer.from('hello-world-not-encrypted').toString('base64url');
  assert.equal(decryptInviteCode(randomB64), randomB64);
});

test('joinTeam accepts encrypted invite token and creates pending join request', async () => {
  const tag = randomUUID().slice(0, 8);
  const admin = await prisma.user.create({
    data: { email: `admin-${tag}@example.com`, name: 'Admin User' },
  });
  const member = await prisma.user.create({
    data: { email: `member-${tag}@example.com`, name: 'Member Requester' },
  });
  const inviteCode = `TEST${tag.toUpperCase()}`;
  const team = await prisma.team.create({
    data: {
      name: `Team Encrypted ${tag}`,
      inviteCode,
      members: { create: { userId: admin.id, role: 'ADMIN' } },
    },
  });

  try {
    const encryptedToken = encryptInviteCode(inviteCode);
    const mock = createMockRes();

    await joinTeam(makeReq(member.id, {}, { code: encryptedToken }), mock.res);

    assert.equal(mock.statusCode, 201);
    assert.equal(mock.body?.success, true);
    assert.equal(mock.body?.data?.teamId, team.id);

    // Verify in database
    const reqInDb = await prisma.teamJoinRequest.findFirst({
      where: { teamId: team.id, userId: member.id },
    });
    assert.equal(reqInDb?.status, 'PENDING');
  } finally {
    await prisma.notification.deleteMany({ where: { userId: admin.id } });
    await prisma.teamJoinRequest.deleteMany({ where: { teamId: team.id } });
    await prisma.teamMember.deleteMany({ where: { teamId: team.id } });
    await prisma.team.deleteMany({ where: { id: team.id } });
    await prisma.user.deleteMany({ where: { id: { in: [admin.id, member.id] } } });
  }
});

test('joinTeam rejects plain unencrypted inviteCode and invalid tokens with 400 without creating TeamJoinRequest', async () => {
  const tag = randomUUID().slice(0, 8);
  const admin = await prisma.user.create({
    data: { email: `reject-admin-${tag}@example.com`, name: 'Reject Admin' },
  });
  const requester = await prisma.user.create({
    data: { email: `reject-member-${tag}@example.com`, name: 'Reject Member' },
  });
  const inviteCode = `PLAIN${tag.toUpperCase()}`;
  const team = await prisma.team.create({
    data: {
      name: `Team Plain Reject ${tag}`,
      inviteCode,
      members: { create: { userId: admin.id, role: 'ADMIN' } },
    },
  });

  try {
    const validToken = encryptInviteCode(inviteCode);
    const raw = Buffer.from(validToken, 'base64url').toString('utf8');
    const parts = raw.split(':');
    const tamperedToken = Buffer.from(
      `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, -2)}${parts[3].endsWith('00') ? 'ff' : '00'}`,
      'utf8',
    ).toString('base64url');

    const invalidInputs = [
      inviteCode,
      inviteCode.toLowerCase(),
      'ABC',
      Buffer.from('not-an-encrypted-token').toString('base64url'),
      tamperedToken,
    ];

    for (const badCode of invalidInputs) {
      const mock = createMockRes();
      await joinTeam(makeReq(requester.id, {}, { code: badCode }), mock.res);
      assert.equal(mock.statusCode, 400, `Expected 400 for input: ${badCode}`);
      assert.equal(mock.body?.success, false);
      assert.equal(mock.body?.message, 'Link undangan tidak valid atau bukan link terenkripsi.');
    }

    const requestCount = await prisma.teamJoinRequest.count({
      where: { teamId: team.id },
    });
    assert.equal(requestCount, 0);
  } finally {
    await prisma.teamJoinRequest.deleteMany({ where: { teamId: team.id } });
    await prisma.teamMember.deleteMany({ where: { teamId: team.id } });
    await prisma.team.deleteMany({ where: { id: team.id } });
    await prisma.user.deleteMany({ where: { id: { in: [admin.id, requester.id] } } });
  }
});

test('listMyTeams, createTeam, getTeam, updateTeam, and updateInvite return inviteCode: null and scope inviteToken', async () => {
  const tag = randomUUID().slice(0, 8);
  const admin = await prisma.user.create({
    data: { email: `ser-admin-${tag}@example.com`, name: 'Serialize Admin' },
  });
  const member = await prisma.user.create({
    data: { email: `ser-member-${tag}@example.com`, name: 'Serialize Member' },
  });
  const inviterMember = await prisma.user.create({
    data: { email: `ser-inviter-${tag}@example.com`, name: 'Serialize Inviter' },
  });

  let createdTeamId: string | null = null;

  try {
    // 1. createTeam returns inviteCode: null and valid encrypted inviteToken
    const createRes = createMockRes();
    await createTeam(
      makeReq(admin.id, {}, {
        name: `Serialized Team ${tag}`,
        memberUserIds: [member.id, inviterMember.id],
      }),
      createRes.res,
    );
    assert.equal(createRes.statusCode, 201);
    const createdTeam = createRes.body?.data;
    createdTeamId = createdTeam.id;

    const dbTeam = await prisma.team.findUniqueOrThrow({ where: { id: createdTeam.id } });
    assert.ok(dbTeam.inviteCode);
    assert.equal(createdTeam.inviteCode, null);
    assert.equal(createdTeam.canManageInvite, true);
    assert.ok(createdTeam.inviteToken);
    assert.equal(decryptEncryptedInviteCode(createdTeam.inviteToken), dbTeam.inviteCode);

    // Grant invite.manage to inviterMember via a project role
    const project = await prisma.project.create({
      data: { teamId: createdTeam.id, name: `Proj ${tag}` },
    });
    const inviterRole = await prisma.projectRole.create({
      data: {
        projectId: project.id,
        name: 'Inviter',
        permissions: ['invite.manage'],
      },
    });
    await prisma.projectMember.create({
      data: { projectId: project.id, userId: inviterMember.id, roleId: inviterRole.id },
    });

    // 2. listMyTeams for admin, inviterMember, and regular member
    const listAdminRes = createMockRes();
    await listMyTeams(makeReq(admin.id), listAdminRes.res);
    assert.equal(listAdminRes.statusCode, 200);
    const adminListed = listAdminRes.body?.data?.find((t: any) => t.id === createdTeam.id);
    assert.equal(adminListed.inviteCode, null);
    assert.equal(adminListed.canManageInvite, true);
    assert.equal(decryptEncryptedInviteCode(adminListed.inviteToken), dbTeam.inviteCode);

    const listInviterRes = createMockRes();
    await listMyTeams(makeReq(inviterMember.id), listInviterRes.res);
    assert.equal(listInviterRes.statusCode, 200);
    const inviterListed = listInviterRes.body?.data?.find((t: any) => t.id === createdTeam.id);
    assert.equal(inviterListed.inviteCode, null);
    assert.equal(inviterListed.canManageInvite, true);
    assert.equal(decryptEncryptedInviteCode(inviterListed.inviteToken), dbTeam.inviteCode);

    const listMemberRes = createMockRes();
    await listMyTeams(makeReq(member.id), listMemberRes.res);
    assert.equal(listMemberRes.statusCode, 200);
    const memberListed = listMemberRes.body?.data?.find((t: any) => t.id === createdTeam.id);
    assert.equal(memberListed.inviteCode, null);
    assert.equal(memberListed.inviteToken, null);
    assert.equal(memberListed.inviteExpiresAt, null);
    assert.equal(memberListed.canManageInvite, false);

    // 3. getTeam for admin, inviterMember, and regular member
    const getAdminRes = createMockRes();
    await getTeam(makeReq(admin.id, { teamId: createdTeam.id }), getAdminRes.res);
    assert.equal(getAdminRes.statusCode, 200);
    assert.equal(getAdminRes.body?.data?.inviteCode, null);
    assert.equal(getAdminRes.body?.data?.canManageInvite, true);
    assert.equal(decryptEncryptedInviteCode(getAdminRes.body?.data?.inviteToken), dbTeam.inviteCode);

    const getInviterRes = createMockRes();
    await getTeam(makeReq(inviterMember.id, { teamId: createdTeam.id }), getInviterRes.res);
    assert.equal(getInviterRes.statusCode, 200);
    assert.equal(getInviterRes.body?.data?.inviteCode, null);
    assert.equal(getInviterRes.body?.data?.canManageInvite, true);
    assert.equal(decryptEncryptedInviteCode(getInviterRes.body?.data?.inviteToken), dbTeam.inviteCode);

    const getMemberRes = createMockRes();
    await getTeam(makeReq(member.id, { teamId: createdTeam.id }), getMemberRes.res);
    assert.equal(getMemberRes.statusCode, 200);
    assert.equal(getMemberRes.body?.data?.inviteCode, null);
    assert.equal(getMemberRes.body?.data?.inviteToken, null);
    assert.equal(getMemberRes.body?.data?.inviteExpiresAt, null);
    assert.equal(getMemberRes.body?.data?.canManageInvite, false);

    // 4. updateTeam never leaks inviteCode
    const updateAdminRes = createMockRes();
    await updateTeam(
      makeReq(admin.id, { teamId: createdTeam.id }, { description: 'Updated desc' }),
      updateAdminRes.res,
    );
    assert.equal(updateAdminRes.statusCode, 200);
    assert.equal(updateAdminRes.body?.data?.inviteCode, null);
    assert.equal(updateAdminRes.body?.data?.canManageInvite, true);
    assert.equal(decryptEncryptedInviteCode(updateAdminRes.body?.data?.inviteToken), dbTeam.inviteCode);

    const updateMemberRes = createMockRes();
    await updateTeam(
      makeReq(member.id, { teamId: createdTeam.id }, { description: 'Member desc' }),
      updateMemberRes.res,
    );
    assert.equal(updateMemberRes.statusCode, 200);
    assert.equal(updateMemberRes.body?.data?.inviteCode, null);
    assert.equal(updateMemberRes.body?.data?.inviteToken, null);
    assert.equal(updateMemberRes.body?.data?.inviteExpiresAt, null);
    assert.equal(updateMemberRes.body?.data?.canManageInvite, false);

    // 5. updateInvite rotates code and returns inviteCode: null + new inviteToken
    const rotateRes = createMockRes();
    await updateInvite(
      makeReq(admin.id, { teamId: createdTeam.id }, { expiresInHours: 24, regenerate: true }),
      rotateRes.res,
    );
    assert.equal(rotateRes.statusCode, 200);
    const rotatedDb = await prisma.team.findUniqueOrThrow({ where: { id: createdTeam.id } });
    assert.notEqual(rotatedDb.inviteCode, dbTeam.inviteCode);
    assert.equal(rotateRes.body?.data?.inviteCode, null);
    assert.equal(rotateRes.body?.data?.canManageInvite, true);
    assert.notEqual(rotateRes.body?.data?.inviteToken, createdTeam.inviteToken);
    assert.equal(decryptEncryptedInviteCode(rotateRes.body?.data?.inviteToken), rotatedDb.inviteCode);
  } finally {
    if (createdTeamId) {
      await prisma.team.deleteMany({ where: { id: createdTeamId } });
    }
    await prisma.user.deleteMany({
      where: { id: { in: [admin.id, member.id, inviterMember.id] } },
    });
  }
});

test('getProject, connectTeam, getOrganization, and sendTaskToProject never leak team.inviteCode', async () => {
  const tag = randomUUID().slice(0, 8);
  const admin = await prisma.user.create({
    data: { email: `leak-admin-${tag}@example.com`, name: 'Leak Check Admin' },
  });
  const inviteCode = `SECRET${tag.toUpperCase()}`;
  const team = await prisma.team.create({
    data: {
      name: `Leak Check Team ${tag}`,
      inviteCode,
      members: { create: { userId: admin.id, role: 'ADMIN' } },
    },
  });
  const project = await prisma.project.create({
    data: {
      teamId: team.id,
      name: `Leak Check Project ${tag}`,
      columns: { create: { name: 'To Do', order: 0 } },
    },
  });
  const org = await prisma.organization.create({
    data: {
      name: `Leak Check Org ${tag}`,
      createdById: admin.id,
      members: { create: { userId: admin.id, role: 'ADMIN' } },
    },
  });

  try {
    const projRes = createMockRes();
    await getProject(makeReq(admin.id, { projectId: project.id }), projRes.res);
    assert.equal(projRes.statusCode, 200);
    assert.equal(projRes.body?.data?.team?.id, team.id);
    assert.equal('inviteCode' in (projRes.body?.data?.team ?? {}), false);

    const connectRes = createMockRes();
    await connectTeam(makeReq(admin.id, { id: org.id }, { teamId: team.id }), connectRes.res);
    assert.equal(connectRes.statusCode, 200);
    assert.equal(connectRes.body?.data?.team?.id, team.id);
    assert.equal('inviteCode' in (connectRes.body?.data?.team ?? {}), false);

    const orgRes = createMockRes();
    await getOrganization(makeReq(admin.id, { id: org.id }), orgRes.res);
    assert.equal(orgRes.statusCode, 200);
    const connTeam = orgRes.body?.data?.connectedTeams?.[0]?.team;
    assert.equal(connTeam?.id, team.id);
    assert.equal('inviteCode' in (connTeam ?? {}), false);

    const taskRes = createMockRes();
    await sendTaskToProject(
      makeReq(admin.id, { id: org.id }, { projectId: project.id, title: 'Leak Check Task' }),
      taskRes.res,
    );
    assert.equal(taskRes.statusCode, 201);
    assert.equal(taskRes.body?.data?.project?.team?.id, team.id);
    assert.equal('inviteCode' in (taskRes.body?.data?.project?.team ?? {}), false);
  } finally {
    await prisma.notification.deleteMany({ where: { userId: admin.id } });
    await prisma.task.deleteMany({ where: { projectId: project.id } });
    await prisma.organization.deleteMany({ where: { id: org.id } });
    await prisma.team.deleteMany({ where: { id: team.id } });
    await prisma.user.deleteMany({ where: { id: admin.id } });
  }
});
