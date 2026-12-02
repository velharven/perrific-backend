import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import type { Request, Response } from 'express';
import {
  addMember,
  connectTeam,
  createOrganization,
  createOrgRole,
  deleteOrganization,
  deleteOrgRole,
  disconnectTeam,
  getOrganization,
  listMyOrganizations,
  listOrgRoles,
  proposeProject,
  removeMember,
  sendTaskToProject,
  setOrgMemberRole,
  updateOrganization,
  updateOrgRole,
} from '../controllers/organizationController';
import organizationRoutes from '../routes/organization.routes';
import {
  ALL_ORG_PERMISSIONS,
  ORG_PERMISSIONS,
  canOrg,
  createDefaultOrgRoles,
  ensureOrgMemberRole,
  resolveDefaultMemberRoleId,
} from './orgPermissions';
import { prisma } from './prisma';

after(() => prisma.$disconnect());

interface MockResHandle {
  res: Response;
  readonly statusCode: number;
  readonly body: { success?: boolean; message?: string; data?: any } | null;
}

function createMockRes(): MockResHandle {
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

function makeReq(userId: string | undefined, params: Record<string, string>, body?: unknown): Request {
  return { userId, params, body } as unknown as Request;
}

function uniqueTag() {
  return randomUUID().replace(/-/g, '').slice(0, 10).toLowerCase();
}

test('createOrganization seeds Admin, Asisten, Member with exact permissions and assigns creator to Admin', async () => {
  const tag = uniqueTag();
  const creator = await prisma.user.create({
    data: { email: `org-seed-${tag}@example.test`, name: 'Creator' },
  });
  let orgId: string | null = null;

  try {
    assert.deepEqual(ALL_ORG_PERMISSIONS, [
      'proposal.create',
      'task.send',
      'team.manage',
      'member.manage',
      'org.manage',
      'role.manage',
    ]);
    assert.deepEqual([...ORG_PERMISSIONS], ALL_ORG_PERMISSIONS);

    const createRes = createMockRes();
    await createOrganization(makeReq(creator.id, {}, { name: `Seed Org ${tag}` }), createRes.res);
    assert.equal(createRes.statusCode, 201);
    const createdOrg = createRes.body?.data;
    assert.ok(createdOrg?.id);
    orgId = createdOrg.id;

    const roles = await prisma.organizationRole.findMany({
      where: { organizationId: createdOrg.id },
      orderBy: { createdAt: 'asc' },
    });
    assert.equal(roles.length, 3);

    const adminRole = roles.find((r) => r.name === 'Admin');
    const asistenRole = roles.find((r) => r.name === 'Asisten');
    const memberRole = roles.find((r) => r.name === 'Member');

    assert.ok(adminRole);
    assert.equal(adminRole.system, 'ADMIN');
    assert.deepEqual(adminRole.permissions, [
      'proposal.create',
      'task.send',
      'team.manage',
      'member.manage',
      'org.manage',
      'role.manage',
    ]);

    assert.ok(asistenRole);
    assert.equal(asistenRole.system, null);
    assert.deepEqual(asistenRole.permissions, [
      'proposal.create',
      'task.send',
      'team.manage',
      'member.manage',
    ]);

    assert.ok(memberRole);
    assert.equal(memberRole.system, null);
    assert.deepEqual(memberRole.permissions, []);

    const creatorMember = await prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: createdOrg.id, userId: creator.id } },
      include: { orgRole: true },
    });
    assert.ok(creatorMember);
    assert.equal(creatorMember.role, 'ADMIN');
    assert.equal(creatorMember.roleId, adminRole.id);
    assert.equal(creatorMember.orgRole?.system, 'ADMIN');

    assert.equal(await canOrg(creator.id, createdOrg.id, 'role.manage'), true);
    assert.equal(await canOrg(undefined, createdOrg.id, 'role.manage'), false);

    const listRolesRes = createMockRes();
    await listOrgRoles(makeReq(creator.id, { id: createdOrg.id }), listRolesRes.res);
    assert.equal(listRolesRes.statusCode, 200);
    assert.equal(listRolesRes.body?.data?.length, 3);
    const listedAdmin = listRolesRes.body?.data?.find((r: any) => r.name === 'Admin');
    assert.equal(listedAdmin?._count?.members, 1);
  } finally {
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: creator.id } });
  }
});

test('Member (view-only) gets 403 on write endpoints and Asisten succeeds on operational endpoints but gets 403 on org/role/delete', async () => {
  const tag = uniqueTag();
  const creator = await prisma.user.create({
    data: { email: `rbac-creator-${tag}@example.test`, name: 'Creator' },
  });
  const memberUser = await prisma.user.create({
    data: { email: `rbac-member-${tag}@example.test`, name: 'View Member' },
  });
  const asistenUser = await prisma.user.create({
    data: { email: `rbac-asisten-${tag}@example.test`, name: 'Asisten User' },
  });
  const extraUser = await prisma.user.create({
    data: { email: `rbac-extra-${tag}@example.test`, name: 'Extra User' },
  });

  const team1 = await prisma.team.create({
    data: {
      name: `RBAC Team 1 ${tag}`,
      members: {
        create: [
          { userId: creator.id, role: 'ADMIN' },
          { userId: asistenUser.id, role: 'ADMIN' },
          { userId: memberUser.id, role: 'MEMBER' },
        ],
      },
      projects: {
        create: {
          name: `RBAC Project ${tag}`,
          status: 'ACTIVE',
          columns: { create: [{ name: 'Todo', color: '#8A8F98', order: 0 }] },
        },
      },
    },
    include: { projects: true },
  });

  const team2 = await prisma.team.create({
    data: {
      name: `RBAC Team 2 ${tag}`,
      members: {
        create: [
          { userId: creator.id, role: 'ADMIN' },
          { userId: asistenUser.id, role: 'ADMIN' },
          { userId: memberUser.id, role: 'MEMBER' },
        ],
      },
    },
  });

  let orgId: string | null = null;

  try {
    const createRes = createMockRes();
    await createOrganization(
      makeReq(creator.id, {}, { name: `RBAC Org ${tag}`, teamIds: [team1.id] }),
      createRes.res,
    );
    assert.equal(createRes.statusCode, 201);
    orgId = createRes.body?.data?.id;
    assert.ok(orgId);

    const roles = await prisma.organizationRole.findMany({ where: { organizationId: orgId } });
    const asistenRole = roles.find((r) => r.name === 'Asisten')!;
    const memberRole = roles.find((r) => r.name === 'Member')!;
    assert.ok(asistenRole && memberRole);

    // Add memberUser and asistenUser as members (start on Member role)
    const addMemRes = createMockRes();
    await addMember(makeReq(creator.id, { id: orgId }, { identifier: memberUser.email }), addMemRes.res);
    assert.equal(addMemRes.statusCode, 201);
    assert.equal(addMemRes.body?.data?.role, 'MEMBER');
    assert.equal(addMemRes.body?.data?.roleId, memberRole.id);

    const addAsisRes = createMockRes();
    await addMember(makeReq(creator.id, { id: orgId }, { identifier: asistenUser.email }), addAsisRes.res);
    assert.equal(addAsisRes.statusCode, 201);

    // Promote asistenUser to Asisten
    const promoteRes = createMockRes();
    await setOrgMemberRole(
      makeReq(creator.id, { id: orgId, userId: asistenUser.id }, { roleId: asistenRole.id }),
      promoteRes.res,
    );
    assert.equal(promoteRes.statusCode, 200);
    assert.equal(promoteRes.body?.data?.role, 'MEMBER');
    assert.equal(promoteRes.body?.data?.orgRole?.id, asistenRole.id);

    // View-only Member can read org and list roles
    const memGetRes = createMockRes();
    await getOrganization(makeReq(memberUser.id, { id: orgId }), memGetRes.res);
    assert.equal(memGetRes.statusCode, 200);
    assert.equal(memGetRes.body?.data?.roles?.length, 3);

    const memRolesRes = createMockRes();
    await listOrgRoles(makeReq(memberUser.id, { id: orgId }), memRolesRes.res);
    assert.equal(memRolesRes.statusCode, 200);

    // View-only Member gets 403 on all write/manage endpoints
    const memPropose = createMockRes();
    await proposeProject(
      makeReq(memberUser.id, { id: orgId }, { teamId: team1.id, name: 'Blocked Proposal' }),
      memPropose.res,
    );
    assert.equal(memPropose.statusCode, 403);

    const memSendTask = createMockRes();
    await sendTaskToProject(
      makeReq(memberUser.id, { id: orgId }, { projectId: team1.projects[0].id, title: 'Blocked Task' }),
      memSendTask.res,
    );
    assert.equal(memSendTask.statusCode, 403);

    const memConnect = createMockRes();
    await connectTeam(makeReq(memberUser.id, { id: orgId }, { teamId: team2.id }), memConnect.res);
    assert.equal(memConnect.statusCode, 403);

    const memDisconnect = createMockRes();
    await disconnectTeam(makeReq(memberUser.id, { id: orgId, teamId: team1.id }), memDisconnect.res);
    assert.equal(memDisconnect.statusCode, 403);

    const memAdd = createMockRes();
    await addMember(makeReq(memberUser.id, { id: orgId }, { identifier: extraUser.email }), memAdd.res);
    assert.equal(memAdd.statusCode, 403);

    const memRemoveOther = createMockRes();
    await removeMember(makeReq(memberUser.id, { id: orgId, userId: asistenUser.id }), memRemoveOther.res);
    assert.equal(memRemoveOther.statusCode, 403);

    const memUpdateOrg = createMockRes();
    await updateOrganization(makeReq(memberUser.id, { id: orgId }, { name: 'Hacked' }), memUpdateOrg.res);
    assert.equal(memUpdateOrg.statusCode, 403);

    const memCreateRole = createMockRes();
    await createOrgRole(
      makeReq(memberUser.id, { id: orgId }, { name: 'Hacker', permissions: ['org.manage'] }),
      memCreateRole.res,
    );
    assert.equal(memCreateRole.statusCode, 403);

    const memSetRole = createMockRes();
    await setOrgMemberRole(
      makeReq(memberUser.id, { id: orgId, userId: asistenUser.id }, { roleId: memberRole.id }),
      memSetRole.res,
    );
    assert.equal(memSetRole.statusCode, 403);

    const memDeleteOrg = createMockRes();
    await deleteOrganization(makeReq(memberUser.id, { id: orgId }), memDeleteOrg.res);
    assert.equal(memDeleteOrg.statusCode, 403);

    // Asisten succeeds on connectTeam, disconnectTeam, proposeProject, sendTaskToProject, addMember, removeMember (non-creator)
    const asisConnect = createMockRes();
    await connectTeam(makeReq(asistenUser.id, { id: orgId }, { teamId: team2.id }), asisConnect.res);
    assert.equal(asisConnect.statusCode, 200);

    const asisDisconnect = createMockRes();
    await disconnectTeam(makeReq(asistenUser.id, { id: orgId, teamId: team2.id }), asisDisconnect.res);
    assert.equal(asisDisconnect.statusCode, 200);

    const asisPropose = createMockRes();
    await proposeProject(
      makeReq(asistenUser.id, { id: orgId }, { teamId: team1.id, name: 'Asisten Proposal' }),
      asisPropose.res,
    );
    assert.equal(asisPropose.statusCode, 201);

    const asisSendTask = createMockRes();
    await sendTaskToProject(
      makeReq(asistenUser.id, { id: orgId }, { projectId: team1.projects[0].id, title: 'Asisten Task' }),
      asisSendTask.res,
    );
    assert.equal(asisSendTask.statusCode, 201);

    const asisAdd = createMockRes();
    await addMember(makeReq(asistenUser.id, { id: orgId }, { identifier: extraUser.email }), asisAdd.res);
    assert.equal(asisAdd.statusCode, 201);

    const asisRemoveExtra = createMockRes();
    await removeMember(makeReq(asistenUser.id, { id: orgId, userId: extraUser.id }), asisRemoveExtra.res);
    assert.equal(asisRemoveExtra.statusCode, 200);

    // Asisten cannot remove creator (400)
    const asisRemoveCreator = createMockRes();
    await removeMember(makeReq(asistenUser.id, { id: orgId, userId: creator.id }), asisRemoveCreator.res);
    assert.equal(asisRemoveCreator.statusCode, 400);

    // Asisten gets 403 on updateOrganization, createOrgRole, updateOrgRole, deleteOrgRole, setOrgMemberRole, deleteOrganization
    const asisUpdateOrg = createMockRes();
    await updateOrganization(makeReq(asistenUser.id, { id: orgId }, { name: 'Blocked Name' }), asisUpdateOrg.res);
    assert.equal(asisUpdateOrg.statusCode, 403);

    const asisCreateRole = createMockRes();
    await createOrgRole(makeReq(asistenUser.id, { id: orgId }, { name: 'SubRole' }), asisCreateRole.res);
    assert.equal(asisCreateRole.statusCode, 403);

    const asisUpdateRole = createMockRes();
    await updateOrgRole(
      makeReq(asistenUser.id, { id: orgId, roleId: memberRole.id }, { name: 'Renamed' }),
      asisUpdateRole.res,
    );
    assert.equal(asisUpdateRole.statusCode, 403);

    const asisDeleteRole = createMockRes();
    await deleteOrgRole(makeReq(asistenUser.id, { id: orgId, roleId: memberRole.id }, {}), asisDeleteRole.res);
    assert.equal(asisDeleteRole.statusCode, 403);

    const asisSetRole = createMockRes();
    await setOrgMemberRole(
      makeReq(asistenUser.id, { id: orgId, userId: memberUser.id }, { roleId: asistenRole.id }),
      asisSetRole.res,
    );
    assert.equal(asisSetRole.statusCode, 403);

    const asisDeleteOrg = createMockRes();
    await deleteOrganization(makeReq(asistenUser.id, { id: orgId }), asisDeleteOrg.res);
    assert.equal(asisDeleteOrg.statusCode, 403);

    // View-only Member CAN remove self
    const memSelfLeave = createMockRes();
    await removeMember(makeReq(memberUser.id, { id: orgId, userId: memberUser.id }), memSelfLeave.res);
    assert.equal(memSelfLeave.statusCode, 200);
  } finally {
    await prisma.notification
      .deleteMany({ where: { userId: { in: [creator.id, memberUser.id, asistenUser.id, extraUser.id] } } })
      .catch(() => {});
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.team.deleteMany({ where: { id: { in: [team1.id, team2.id] } } });
    await prisma.user.deleteMany({
      where: { id: { in: [creator.id, memberUser.id, asistenUser.id, extraUser.id] } },
    });
  }
});

test('Custom roles with org.manage and role.manage exercise granular permissions', async () => {
  const tag = uniqueTag();
  const creator = await prisma.user.create({
    data: { email: `custom-creator-${tag}@example.test`, name: 'Creator' },
  });
  const orgMgr = await prisma.user.create({
    data: { email: `custom-orgmgr-${tag}@example.test`, name: 'Org Manager' },
  });
  const roleMgr = await prisma.user.create({
    data: { email: `custom-rolemgr-${tag}@example.test`, name: 'Role Manager' },
  });
  let orgId: string | null = null;

  try {
    const createRes = createMockRes();
    await createOrganization(makeReq(creator.id, {}, { name: `Custom Role Org ${tag}` }), createRes.res);
    assert.equal(createRes.statusCode, 201);
    orgId = createRes.body?.data?.id;
    assert.ok(orgId);

    await addMember(makeReq(creator.id, { id: orgId }, { identifier: orgMgr.email }), createMockRes().res);
    await addMember(makeReq(creator.id, { id: orgId }, { identifier: roleMgr.email }), createMockRes().res);

    const orgManageRoleRes = createMockRes();
    await createOrgRole(
      makeReq(creator.id, { id: orgId }, { name: 'Brand Lead', permissions: ['org.manage'] }),
      orgManageRoleRes.res,
    );
    assert.equal(orgManageRoleRes.statusCode, 201);
    const brandLeadRoleId = orgManageRoleRes.body?.data?.id;

    const roleManageRoleRes = createMockRes();
    await createOrgRole(
      makeReq(creator.id, { id: orgId }, { name: 'HR Lead', permissions: ['role.manage'] }),
      roleManageRoleRes.res,
    );
    assert.equal(roleManageRoleRes.statusCode, 201);
    const hrLeadRoleId = roleManageRoleRes.body?.data?.id;

    await setOrgMemberRole(
      makeReq(creator.id, { id: orgId, userId: orgMgr.id }, { roleId: brandLeadRoleId }),
      createMockRes().res,
    );
    await setOrgMemberRole(
      makeReq(creator.id, { id: orgId, userId: roleMgr.id }, { roleId: hrLeadRoleId }),
      createMockRes().res,
    );

    // Custom role with org.manage can call updateOrganization, blocked from role.manage
    const updateOrgRes = createMockRes();
    await updateOrganization(makeReq(orgMgr.id, { id: orgId }, { name: `Renamed Org ${tag}` }), updateOrgRes.res);
    assert.equal(updateOrgRes.statusCode, 200);
    assert.equal(updateOrgRes.body?.data?.name, `Renamed Org ${tag}`);

    const blockedRoleCreate = createMockRes();
    await createOrgRole(makeReq(orgMgr.id, { id: orgId }, { name: 'Denied' }), blockedRoleCreate.res);
    assert.equal(blockedRoleCreate.statusCode, 403);

    // Custom role with role.manage can call createOrgRole & setOrgMemberRole, blocked from org.manage
    const hrCreateRole = createMockRes();
    await createOrgRole(
      makeReq(roleMgr.id, { id: orgId }, { name: 'Reporter', permissions: ['proposal.create'] }),
      hrCreateRole.res,
    );
    assert.equal(hrCreateRole.statusCode, 201);
    const reporterRoleId = hrCreateRole.body?.data?.id;

    const hrAssign = createMockRes();
    await setOrgMemberRole(
      makeReq(roleMgr.id, { id: orgId, userId: orgMgr.id }, { roleId: reporterRoleId }),
      hrAssign.res,
    );
    assert.equal(hrAssign.statusCode, 200);
    assert.equal(hrAssign.body?.data?.roleId, reporterRoleId);

    const hrBlockedOrgUpdate = createMockRes();
    await updateOrganization(makeReq(roleMgr.id, { id: orgId }, { name: 'Nope' }), hrBlockedOrgUpdate.res);
    assert.equal(hrBlockedOrgUpdate.statusCode, 403);
  } finally {
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: { in: [creator.id, orgMgr.id, roleMgr.id] } } });
  }
});

test('Admin role is locked (422); Asisten & Member can be updated, renamed, and deleted with migration', async () => {
  const tag = uniqueTag();
  const creator = await prisma.user.create({
    data: { email: `role-crud-adm-${tag}@example.test`, name: 'Creator' },
  });
  const memberA = await prisma.user.create({
    data: { email: `role-crud-a-${tag}@example.test`, name: 'Member A' },
  });
  const memberB = await prisma.user.create({
    data: { email: `role-crud-b-${tag}@example.test`, name: 'Member B' },
  });
  const team = await prisma.team.create({
    data: {
      name: `Role CRUD Team ${tag}`,
      members: { create: [{ userId: creator.id, role: 'ADMIN' }, { userId: memberA.id, role: 'ADMIN' }] },
    },
  });

  let orgId: string | null = null;
  let otherOrgId: string | null = null;

  try {
    const createRes = createMockRes();
    await createOrganization(makeReq(creator.id, {}, { name: `Role CRUD Org ${tag}` }), createRes.res);
    orgId = createRes.body?.data?.id;
    assert.ok(orgId);

    const otherOrgRes = createMockRes();
    await createOrganization(makeReq(creator.id, {}, { name: `Other Org ${tag}` }), otherOrgRes.res);
    otherOrgId = otherOrgRes.body?.data?.id;
    assert.ok(otherOrgId);
    const otherOrgRole = await prisma.organizationRole.findFirst({ where: { organizationId: otherOrgId } });
    assert.ok(otherOrgRole);

    const roles = await prisma.organizationRole.findMany({ where: { organizationId: orgId } });
    const adminRole = roles.find((r) => r.name === 'Admin')!;
    const asistenRole = roles.find((r) => r.name === 'Asisten')!;
    const memberRole = roles.find((r) => r.name === 'Member')!;

    // Admin role cannot be updated or deleted (422)
    const updAdminRes = createMockRes();
    await updateOrgRole(
      makeReq(creator.id, { id: orgId, roleId: adminRole.id }, { name: 'Super Admin', permissions: [] }),
      updAdminRes.res,
    );
    assert.equal(updAdminRes.statusCode, 422);

    const delAdminRes = createMockRes();
    await deleteOrgRole(
      makeReq(creator.id, { id: orgId, roleId: adminRole.id }, { targetRoleId: asistenRole.id }),
      delAdminRes.res,
    );
    assert.equal(delAdminRes.statusCode, 422);

    // Duplicate role name returns 409 on create & update
    const dupCreateRes = createMockRes();
    await createOrgRole(makeReq(creator.id, { id: orgId }, { name: 'Asisten', permissions: [] }), dupCreateRes.res);
    assert.equal(dupCreateRes.statusCode, 409);

    const dupUpdateRes = createMockRes();
    await updateOrgRole(
      makeReq(creator.id, { id: orgId, roleId: memberRole.id }, { name: 'Asisten' }),
      dupUpdateRes.res,
    );
    assert.equal(dupUpdateRes.statusCode, 409);

    // Add memberA (gets Member) & memberB (assigned Asisten)
    await addMember(makeReq(creator.id, { id: orgId }, { identifier: memberA.email }), createMockRes().res);
    await addMember(makeReq(creator.id, { id: orgId }, { identifier: memberB.email }), createMockRes().res);
    await setOrgMemberRole(
      makeReq(creator.id, { id: orgId, userId: memberB.id }, { roleId: asistenRole.id }),
      createMockRes().res,
    );

    // Edit & rename Asisten: remove team.manage, rename to Koordinator
    const editAsistenRes = createMockRes();
    await updateOrgRole(
      makeReq(
        creator.id,
        { id: orgId, roleId: asistenRole.id },
        { name: 'Koordinator', permissions: ['proposal.create', 'task.send'] },
      ),
      editAsistenRes.res,
    );
    assert.equal(editAsistenRes.statusCode, 200);
    assert.equal(editAsistenRes.body?.data?.name, 'Koordinator');
    assert.deepEqual(editAsistenRes.body?.data?.permissions, ['proposal.create', 'task.send']);

    // Verify memberB lost team.manage immediately
    const blockedConnect = createMockRes();
    await connectTeam(makeReq(memberB.id, { id: orgId }, { teamId: team.id }), blockedConnect.res);
    assert.equal(blockedConnect.statusCode, 403);

    // Edit & rename Member role: grant team.manage, rename to Viewer
    const editMemberRes = createMockRes();
    await updateOrgRole(
      makeReq(creator.id, { id: orgId, roleId: memberRole.id }, { name: 'Viewer', permissions: ['team.manage'] }),
      editMemberRes.res,
    );
    assert.equal(editMemberRes.statusCode, 200);
    const allowedConnect = createMockRes();
    await connectTeam(makeReq(memberA.id, { id: orgId }, { teamId: team.id }), allowedConnect.res);
    assert.equal(allowedConnect.statusCode, 200);

    // Deleting assigned role without targetRoleId, self targetRoleId, or cross-org targetRoleId -> 422
    const delNoTarget = createMockRes();
    await deleteOrgRole(makeReq(creator.id, { id: orgId, roleId: memberRole.id }), delNoTarget.res);
    assert.equal(delNoTarget.statusCode, 422);

    const delSelfTarget = createMockRes();
    await deleteOrgRole(
      makeReq(creator.id, { id: orgId, roleId: memberRole.id }, { targetRoleId: memberRole.id }),
      delSelfTarget.res,
    );
    assert.equal(delSelfTarget.statusCode, 422);

    const delCrossOrg = createMockRes();
    await deleteOrgRole(
      makeReq(creator.id, { id: orgId, roleId: memberRole.id }, { targetRoleId: otherOrgRole.id }),
      delCrossOrg.res,
    );
    assert.equal(delCrossOrg.statusCode, 422);

    // Delete Viewer (formerly Member) migrating memberA -> Koordinator (formerly Asisten)
    const delWithMigrate = createMockRes();
    await deleteOrgRole(
      makeReq(creator.id, { id: orgId, roleId: memberRole.id }, { targetRoleId: asistenRole.id }),
      delWithMigrate.res,
    );
    assert.equal(delWithMigrate.statusCode, 200);
    assert.deepEqual(delWithMigrate.body?.data, { id: memberRole.id, movedCount: 1 });

    const migratedA = await prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId: memberA.id } },
    });
    assert.equal(migratedA?.roleId, asistenRole.id);
    assert.equal(migratedA?.role, 'MEMBER');

    // Delete Koordinator migrating memberA + memberB -> Admin role (syncs role: 'ADMIN')
    const delToAdmin = createMockRes();
    await deleteOrgRole(
      makeReq(creator.id, { id: orgId, roleId: asistenRole.id }, { targetRoleId: adminRole.id }),
      delToAdmin.res,
    );
    assert.equal(delToAdmin.statusCode, 200);
    assert.deepEqual(delToAdmin.body?.data, { id: asistenRole.id, movedCount: 2 });

    const promotedMembers = await prisma.organizationMember.findMany({
      where: { organizationId: orgId, userId: { in: [memberA.id, memberB.id] } },
    });
    assert.equal(promotedMembers.length, 2);
    for (const pm of promotedMembers) {
      assert.equal(pm.roleId, adminRole.id);
      assert.equal(pm.role, 'ADMIN');
    }

    // Create and immediately delete empty custom role without targetRoleId
    const tempRoleRes = createMockRes();
    await createOrgRole(makeReq(creator.id, { id: orgId }, { name: 'Temp Role' }), tempRoleRes.res);
    assert.equal(tempRoleRes.statusCode, 201);
    const delEmptyRes = createMockRes();
    await deleteOrgRole(makeReq(creator.id, { id: orgId, roleId: tempRoleRes.body?.data?.id }), delEmptyRes.res);
    assert.equal(delEmptyRes.statusCode, 200);
    assert.deepEqual(delEmptyRes.body?.data, { id: tempRoleRes.body?.data?.id, movedCount: 0 });
  } finally {
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    if (otherOrgId) await prisma.organization.deleteMany({ where: { id: otherOrgId } });
    await prisma.team.deleteMany({ where: { id: team.id } });
    await prisma.user.deleteMany({ where: { id: { in: [creator.id, memberA.id, memberB.id] } } });
  }
});

test('addMember after Member role is deleted falls back to lowest-permission non-ADMIN role, then Admin', async () => {
  const tag = uniqueTag();
  const creator = await prisma.user.create({
    data: { email: `fallback-adm-${tag}@example.test`, name: 'Creator' },
  });
  const userLow = await prisma.user.create({
    data: { email: `fallback-low-${tag}@example.test`, name: 'User Low' },
  });
  const userAdminFallback = await prisma.user.create({
    data: { email: `fallback-high-${tag}@example.test`, name: 'User Admin Fallback' },
  });
  let orgId: string | null = null;

  try {
    const createRes = createMockRes();
    await createOrganization(makeReq(creator.id, {}, { name: `Fallback Org ${tag}` }), createRes.res);
    orgId = createRes.body?.data?.id;
    assert.ok(orgId);

    const roles = await prisma.organizationRole.findMany({ where: { organizationId: orgId } });
    const adminRole = roles.find((r) => r.name === 'Admin')!;
    const asistenRole = roles.find((r) => r.name === 'Asisten')!;
    const memberRole = roles.find((r) => r.name === 'Member')!;

    // Create custom role with 1 permission (fewer than Asisten's 4) and delete Member role
    const observerRes = createMockRes();
    await createOrgRole(
      makeReq(creator.id, { id: orgId }, { name: 'Observer', permissions: ['proposal.create'] }),
      observerRes.res,
    );
    assert.equal(observerRes.statusCode, 201);
    const observerRoleId = observerRes.body?.data?.id;

    const delMemberRes = createMockRes();
    await deleteOrgRole(makeReq(creator.id, { id: orgId, roleId: memberRole.id }), delMemberRes.res);
    assert.equal(delMemberRes.statusCode, 200);

    assert.equal(await resolveDefaultMemberRoleId(orgId), observerRoleId);

    const addLowRes = createMockRes();
    await addMember(makeReq(creator.id, { id: orgId }, { identifier: userLow.email }), addLowRes.res);
    assert.equal(addLowRes.statusCode, 201);
    assert.equal(addLowRes.body?.data?.roleId, observerRoleId);
    assert.equal(addLowRes.body?.data?.role, 'MEMBER');

    // Delete Observer (migrating userLow to Admin) and Asisten -> only Admin remains
    await deleteOrgRole(
      makeReq(creator.id, { id: orgId, roleId: observerRoleId }, { targetRoleId: adminRole.id }),
      createMockRes().res,
    );
    await deleteOrgRole(makeReq(creator.id, { id: orgId, roleId: asistenRole.id }), createMockRes().res);

    assert.equal(await resolveDefaultMemberRoleId(orgId), adminRole.id);

    const addFallbackAdminRes = createMockRes();
    await addMember(
      makeReq(creator.id, { id: orgId }, { identifier: userAdminFallback.email }),
      addFallbackAdminRes.res,
    );
    assert.equal(addFallbackAdminRes.statusCode, 201);
    assert.equal(addFallbackAdminRes.body?.data?.roleId, adminRole.id);
    assert.equal(addFallbackAdminRes.body?.data?.role, 'ADMIN');
  } finally {
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: { in: [creator.id, userLow.id, userAdminFallback.id] } } });
  }
});

test('setOrgMemberRole rejects changing creator (400) and self (400) and syncs OrganizationMember.role', async () => {
  const tag = uniqueTag();
  const creator = await prisma.user.create({
    data: { email: `setrole-creator-${tag}@example.test`, name: 'Creator' },
  });
  const secondAdmin = await prisma.user.create({
    data: { email: `setrole-adm2-${tag}@example.test`, name: 'Second Admin' },
  });
  const targetUser = await prisma.user.create({
    data: { email: `setrole-target-${tag}@example.test`, name: 'Target User' },
  });
  const outsider = await prisma.user.create({
    data: { email: `setrole-out-${tag}@example.test`, name: 'Outsider' },
  });
  let orgId: string | null = null;
  let otherOrgId: string | null = null;

  try {
    const createRes = createMockRes();
    await createOrganization(makeReq(creator.id, {}, { name: `SetRole Org ${tag}` }), createRes.res);
    orgId = createRes.body?.data?.id;
    assert.ok(orgId);

    const otherOrgRes = createMockRes();
    await createOrganization(makeReq(creator.id, {}, { name: `Other SetRole Org ${tag}` }), otherOrgRes.res);
    otherOrgId = otherOrgRes.body?.data?.id;
    assert.ok(otherOrgId);
    const otherRole = await prisma.organizationRole.findFirst({ where: { organizationId: otherOrgId } });
    assert.ok(otherRole);

    const roles = await prisma.organizationRole.findMany({ where: { organizationId: orgId } });
    const adminRole = roles.find((r) => r.name === 'Admin')!;
    const asistenRole = roles.find((r) => r.name === 'Asisten')!;
    const memberRole = roles.find((r) => r.name === 'Member')!;

    await addMember(makeReq(creator.id, { id: orgId }, { identifier: secondAdmin.email }), createMockRes().res);
    await addMember(makeReq(creator.id, { id: orgId }, { identifier: targetUser.email }), createMockRes().res);

    // Promote secondAdmin to Admin role -> role synced to ADMIN
    const promoRes = createMockRes();
    await setOrgMemberRole(
      makeReq(creator.id, { id: orgId, userId: secondAdmin.id }, { roleId: adminRole.id }),
      promoRes.res,
    );
    assert.equal(promoRes.statusCode, 200);
    assert.equal(promoRes.body?.data?.role, 'ADMIN');
    assert.equal(promoRes.body?.data?.roleId, adminRole.id);
    assert.equal(promoRes.body?.data?.orgRole?.system, 'ADMIN');

    // secondAdmin cannot change creator's role (400)
    const changeCreatorRes = createMockRes();
    await setOrgMemberRole(
      makeReq(secondAdmin.id, { id: orgId, userId: creator.id }, { roleId: memberRole.id }),
      changeCreatorRes.res,
    );
    assert.equal(changeCreatorRes.statusCode, 400);

    // secondAdmin cannot change own role (400)
    const changeSelfRes = createMockRes();
    await setOrgMemberRole(
      makeReq(secondAdmin.id, { id: orgId, userId: secondAdmin.id }, { roleId: memberRole.id }),
      changeSelfRes.res,
    );
    assert.equal(changeSelfRes.statusCode, 400);

    // Invalid / cross-org roleId -> 422
    const invalidRoleRes = createMockRes();
    await setOrgMemberRole(
      makeReq(creator.id, { id: orgId, userId: targetUser.id }, { roleId: otherRole.id }),
      invalidRoleRes.res,
    );
    assert.equal(invalidRoleRes.statusCode, 422);

    // Non-member user -> 404
    const missingMemberRes = createMockRes();
    await setOrgMemberRole(
      makeReq(creator.id, { id: orgId, userId: outsider.id }, { roleId: asistenRole.id }),
      missingMemberRes.res,
    );
    assert.equal(missingMemberRes.statusCode, 404);

    // Promote targetUser to Admin, then demote to Asisten -> syncs OrganizationMember.role ADMIN -> MEMBER
    const toAdmin = createMockRes();
    await setOrgMemberRole(
      makeReq(creator.id, { id: orgId, userId: targetUser.id }, { roleId: adminRole.id }),
      toAdmin.res,
    );
    assert.equal(toAdmin.statusCode, 200);
    assert.equal(toAdmin.body?.data?.role, 'ADMIN');

    const toAsisten = createMockRes();
    await setOrgMemberRole(
      makeReq(creator.id, { id: orgId, userId: targetUser.id }, { roleId: asistenRole.id }),
      toAsisten.res,
    );
    assert.equal(toAsisten.statusCode, 200);
    assert.equal(toAsisten.body?.data?.role, 'MEMBER');
    assert.equal(toAsisten.body?.data?.roleId, asistenRole.id);
    assert.equal(toAsisten.body?.data?.orgRole?.name, 'Asisten');

    const dbTarget = await prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId: targetUser.id } },
    });
    assert.equal(dbTarget?.role, 'MEMBER');
    assert.equal(dbTarget?.roleId, asistenRole.id);
  } finally {
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    if (otherOrgId) await prisma.organization.deleteMany({ where: { id: otherOrgId } });
    await prisma.user.deleteMany({
      where: { id: { in: [creator.id, secondAdmin.id, targetUser.id, outsider.id] } },
    });
  }
});

test('Lazy backfill on raw prisma.organization.create populates roles and orgRole on getOrganization & listMyOrganizations', async () => {
  const tag = uniqueTag();
  const admin = await prisma.user.create({
    data: { email: `legacy-adm-${tag}@example.test`, name: 'Legacy Admin' },
  });
  const member = await prisma.user.create({
    data: { email: `legacy-mem-${tag}@example.test`, name: 'Legacy Member' },
  });

  // Legacy organizations created directly via Prisma without roles or roleId
  const rawOrg1 = await prisma.organization.create({
    data: {
      name: `Legacy Org Get ${tag}`,
      createdById: admin.id,
      members: {
        create: [
          { userId: admin.id, role: 'ADMIN' },
          { userId: member.id, role: 'MEMBER' },
        ],
      },
    },
  });

  const rawOrg2 = await prisma.organization.create({
    data: {
      name: `Legacy Org List ${tag}`,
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
    // 1. getOrganization backfills rawOrg1 roles and members[].orgRole
    const getRes = createMockRes();
    await getOrganization(makeReq(admin.id, { id: rawOrg1.id }), getRes.res);
    assert.equal(getRes.statusCode, 200);
    const fetched = getRes.body?.data;
    assert.equal(fetched?.roles?.length, 3);
    assert.deepEqual(
      fetched?.roles?.map((r: any) => r.name),
      ['Admin', 'Asisten', 'Member'],
    );
    const fetchedAdmin = fetched?.members?.find((m: any) => m.user.id === admin.id);
    const fetchedMember = fetched?.members?.find((m: any) => m.user.id === member.id);
    assert.equal(fetchedAdmin?.orgRole?.name, 'Admin');
    assert.equal(fetchedAdmin?.orgRole?.system, 'ADMIN');
    assert.equal(fetchedMember?.orgRole?.name, 'Member');
    assert.deepEqual(fetchedMember?.orgRole?.permissions, []);

    // 2. listMyOrganizations backfills rawOrg2 roles and members[].orgRole
    const listRes = createMockRes();
    await listMyOrganizations(makeReq(member.id, {}), listRes.res);
    assert.equal(listRes.statusCode, 200);
    const listed2 = listRes.body?.data?.find((o: any) => o.id === rawOrg2.id);
    assert.ok(listed2);
    const listedAdmin = listed2.members?.find((m: any) => m.user.id === admin.id);
    const listedMember = listed2.members?.find((m: any) => m.user.id === member.id);
    assert.equal(listedAdmin?.orgRole?.name, 'Admin');
    assert.equal(listedAdmin?.orgRole?.system, 'ADMIN');
    assert.equal(listedMember?.orgRole?.name, 'Member');
    assert.deepEqual(listedMember?.orgRole?.permissions, []);

    const dbRoles2 = await prisma.organizationRole.findMany({ where: { organizationId: rawOrg2.id } });
    assert.equal(dbRoles2.length, 3);

    // 3. ensureOrgMemberRole & createDefaultOrgRoles work directly on a raw org too
    const rawOrg3 = await prisma.organization.create({
      data: {
        name: `Legacy Org Ensure ${tag}`,
        createdById: admin.id,
        members: { create: [{ userId: admin.id, role: 'ADMIN' }] },
      },
    });
    try {
      await createDefaultOrgRoles(rawOrg3.id);
      const ensured = await ensureOrgMemberRole(rawOrg3.id, admin.id);
      assert.equal(ensured?.orgRole?.system, 'ADMIN');
      assert.equal(ensured?.orgRole?.name, 'Admin');
    } finally {
      await prisma.organization.deleteMany({ where: { id: rawOrg3.id } });
    }
  } finally {
    await prisma.organization.deleteMany({ where: { id: { in: [rawOrg1.id, rawOrg2.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [admin.id, member.id] } } });
  }
});

test('organizationRoutes registers role and member role endpoints', () => {
  const layers = (organizationRoutes as any).stack ?? [];
  const registered = layers
    .filter((l: any) => l.route)
    .flatMap((l: any) =>
      Object.keys(l.route.methods)
        .filter((m) => l.route.methods[m])
        .map((m) => `${m.toUpperCase()} ${l.route.path}`),
    );

  for (const expected of [
    'GET /:id/roles',
    'POST /:id/roles',
    'PATCH /:id/roles/:roleId',
    'DELETE /:id/roles/:roleId',
    'PATCH /:id/members/:userId',
  ]) {
    assert.ok(registered.includes(expected), `Expected route ${expected} to be registered`);
  }
});
