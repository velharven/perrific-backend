import type { Prisma, TeamRole } from '@prisma/client';
import { prisma } from './prisma';

// Kunci izin organisasi yang dapat diatur per role pada tab Role organisasi.
export const ORG_PERMISSIONS = [
  'proposal.create',
  'task.send',
  'team.manage',
  'member.manage',
  'org.manage',
  'role.manage',
] as const;

export type OrgPermissionKey = (typeof ORG_PERMISSIONS)[number];

export const ALL_ORG_PERMISSIONS: string[] = [...ORG_PERMISSIONS];

const ASISTEN_PERMS: string[] = [
  'proposal.create',
  'task.send',
  'team.manage',
  'member.manage',
];

export const orgRoleSelect = {
  id: true,
  name: true,
  system: true,
  permissions: true,
} as const;

export type OrganizationMemberWithRole = Prisma.OrganizationMemberGetPayload<{
  include: { orgRole: { select: typeof orgRoleSelect } };
}>;

type OrgRoleSummary = Prisma.OrganizationRoleGetPayload<{
  select: typeof orgRoleSelect;
}>;

/** Membuat 3 role bawaan organisasi (Admin, Asisten, Member) secara idempoten. */
export async function createDefaultOrgRoles(
  organizationId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<void> {
  const defs: { name: string; system: string | null; permissions: string[] }[] = [
    { name: 'Admin', system: 'ADMIN', permissions: ALL_ORG_PERMISSIONS },
    { name: 'Asisten', system: null, permissions: ASISTEN_PERMS },
    { name: 'Member', system: null, permissions: [] },
  ];
  for (const d of defs) {
    try {
      await db.organizationRole.upsert({
        where: { organizationId_name: { organizationId, name: d.name } },
        update: {},
        create: { organizationId, name: d.name, system: d.system, permissions: d.permissions },
      });
    } catch (e: unknown) {
      if ((e as { code?: string })?.code !== 'P2002') throw e;
    }
  }
}

async function loadOrSeedOrgRoles(
  organizationId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<OrgRoleSummary[]> {
  let roles = await db.organizationRole.findMany({
    where: { organizationId },
    orderBy: { createdAt: 'asc' },
    select: orgRoleSelect,
  });
  if (roles.length === 0) {
    await createDefaultOrgRoles(organizationId, db);
    roles = await db.organizationRole.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'asc' },
      select: orgRoleSelect,
    });
  }
  return roles;
}

function pickFallbackMemberRoleId(roles: OrgRoleSummary[]): string | null {
  const memberRole = roles.find((r) => r.name === 'Member');
  if (memberRole) return memberRole.id;

  const nonAdmin = roles.filter((r) => r.system !== 'ADMIN');
  if (nonAdmin.length > 0) {
    nonAdmin.sort((a, b) => a.permissions.length - b.permissions.length);
    return nonAdmin[0].id;
  }

  const adminRole = roles.find((r) => r.system === 'ADMIN');
  return adminRole?.id ?? roles[0]?.id ?? null;
}

function pickRoleIdForMember(roles: OrgRoleSummary[], memberRole: TeamRole): string | null {
  if (memberRole === 'ADMIN') {
    const adminRole = roles.find((r) => r.system === 'ADMIN');
    if (adminRole) return adminRole.id;
  }
  return pickFallbackMemberRoleId(roles);
}

/** Menentukan roleId bawaan bagi anggota baru: Member -> seed defaults -> non-ADMIN izin tersedikit -> ADMIN. */
export async function resolveDefaultMemberRoleId(
  organizationId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<string | null> {
  const roles = await loadOrSeedOrgRoles(organizationId, db);
  return pickFallbackMemberRoleId(roles);
}

/** Memastikan seluruh anggota organisasi yang belum punya roleId tertaut ke role yang sesuai. */
export async function backfillOrgRoles(
  organizationId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<void> {
  const roles = await loadOrSeedOrgRoles(organizationId, db);
  const unlinked = await db.organizationMember.findMany({
    where: { organizationId, roleId: null },
    select: { role: true },
  });
  if (unlinked.length === 0) return;

  const adminRoleId = pickRoleIdForMember(roles, 'ADMIN');
  const memberRoleId = pickRoleIdForMember(roles, 'MEMBER');

  if (adminRoleId && unlinked.some((m) => m.role === 'ADMIN')) {
    await db.organizationMember.updateMany({
      where: { organizationId, roleId: null, role: 'ADMIN' },
      data: { roleId: adminRoleId },
    });
  }
  if (memberRoleId && unlinked.some((m) => m.role !== 'ADMIN')) {
    await db.organizationMember.updateMany({
      where: { organizationId, roleId: null, role: { not: 'ADMIN' } },
      data: { roleId: memberRoleId },
    });
  }
}

/** Memastikan baris OrganizationMember punya roleId & orgRole (lazy backfill untuk data lama). */
export async function ensureOrgMemberRole(
  organizationId: string,
  userId: string,
): Promise<OrganizationMemberWithRole | null> {
  const member = await prisma.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    include: { orgRole: { select: orgRoleSelect } },
  });
  if (!member) return null;
  if (member.roleId && member.orgRole) return member;

  const roles = await loadOrSeedOrgRoles(organizationId);
  const targetRoleId = pickRoleIdForMember(roles, member.role);
  if (!targetRoleId) return member;

  return prisma.organizationMember.update({
    where: { id: member.id },
    data: { roleId: targetRoleId },
    include: { orgRole: { select: orgRoleSelect } },
  });
}

/** Memeriksa apakah user memiliki izin organisasi tertentu berdasarkan role-nya. */
export async function canOrg(
  userId: string | undefined,
  orgId: string,
  perm: OrgPermissionKey,
): Promise<boolean> {
  if (!userId) return false;
  const member = await ensureOrgMemberRole(orgId, userId);
  if (!member) return false;
  if (member.orgRole?.system === 'ADMIN') return true;
  return member.orgRole?.permissions.includes(perm) ?? false;
}
