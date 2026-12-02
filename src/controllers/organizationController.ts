import type { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { sendError } from '../lib/errors';
import { AVATAR_RE, avatarUrlField } from '../lib/avatar';
import { emitToUser } from '../lib/socket';
import { assigneesInclude, columnSelect, createdBySelect, uniqIds, withAssignees } from '../lib/taskAssignees';
import { teamPublicSelect } from '../lib/inviteCode';
import {
  findUserByMemberIdentifier,
  findUserByParsedIdentifier,
  parseMemberIdentifier,
} from '../lib/organizationMember';
import {
  ORG_PERMISSIONS,
  type OrgPermissionKey,
  type OrganizationMemberWithRole,
  backfillOrgRoles,
  canOrg,
  createDefaultOrgRoles,
  ensureOrgMemberRole,
  orgRoleSelect,
  resolveDefaultMemberRoleId,
} from '../lib/orgPermissions';

const createOrgSchema = z.object({
  name: z.string().trim().min(1, 'Nama organisasi wajib diisi').max(60, 'Nama maksimal 60 karakter'),
  description: z.string().max(500).optional(),
  teamIds: z.array(z.string().min(1)).optional(),
});

const updateOrgSchema = z.object({
  name: z.string().trim().min(1, 'Nama organisasi wajib diisi').max(60).optional(),
  description: z.string().max(500).nullable().optional(),
  avatarUrl: avatarUrlField,
});

const proposeProjectSchema = z.object({
  teamId: z.string().min(1, 'Tim tujuan wajib dipilih'),
  name: z.string().trim().min(1, 'Nama project wajib diisi').max(60),
  description: z.string().max(500).optional(),
});

const sendTaskSchema = z.object({
  projectId: z.string().min(1, 'Project tujuan wajib dipilih'),
  columnId: z.string().min(1).optional(),
  title: z.string().trim().min(1, 'Judul task wajib diisi').max(120),
  description: z.string().max(2000).optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).default('MEDIUM'),
  dueDate: z.string().optional(),
  assigneeIds: z.array(z.string().min(1)).optional(),
});

const connectTeamSchema = z
  .object({
    teamId: z.string().min(1).optional(),
    teamIds: z.array(z.string().min(1)).min(1).optional(),
  })
  .refine((d) => Boolean(d.teamId || (d.teamIds && d.teamIds.length > 0)), {
    message: 'Minimal satu tim harus dipilih',
  });

const orgMemberUserSelect = {
  id: true,
  name: true,
  email: true,
  username: true,
  avatarUrl: true,
} as const;

const addMemberSchema = z
  .object({
    identifier: z.string().trim().min(1).optional(),
    email: z.string().trim().min(1).optional(),
    username: z.string().trim().min(1).optional(),
  })
  .refine((d) => Boolean(d.identifier || d.email || d.username), {
    message: 'Email atau username wajib diisi',
  });

function isUniqueConflict(e: unknown) {
  return (e as { code?: string })?.code === 'P2002';
}

// Helper: Pastikan user terautentikasi, anggota organisasi, dan (bila perlu) punya izin tertentu.
async function requireOrgAccess(
  req: Request,
  res: Response,
  orgId: string,
  perm?: OrgPermissionKey,
  forbiddenMessage = 'Anda tidak memiliki izin untuk melakukan aksi ini',
): Promise<OrganizationMemberWithRole | null> {
  if (!req.userId) {
    sendError(res, 401, 'Tidak terautentikasi');
    return null;
  }

  const membership = await ensureOrgMemberRole(orgId, req.userId);
  if (!membership) {
    const orgExists = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true },
    });
    sendError(
      res,
      orgExists ? 403 : 404,
      orgExists ? 'Anda bukan anggota organisasi ini' : 'Organisasi tidak ditemukan',
    );
    return null;
  }

  if (perm && !(await canOrg(req.userId, orgId, perm))) {
    sendError(res, 403, forbiddenMessage);
    return null;
  }

  return membership;
}

export async function listMyOrganizations(req: Request, res: Response) {
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');

  const needBackfill = await prisma.organization.findMany({
    where: {
      members: { some: { userId: req.userId } },
      OR: [{ roles: { none: {} } }, { members: { some: { roleId: null } } }],
    },
    select: { id: true },
  });
  for (const org of needBackfill) {
    await backfillOrgRoles(org.id);
  }

  const organizations = await prisma.organization.findMany({
    where: {
      members: { some: { userId: req.userId } },
    },
    include: {
      members: {
        include: {
          user: {
            select: orgMemberUserSelect,
          },
          orgRole: {
            select: orgRoleSelect,
          },
        },
      },
      connectedTeams: {
        include: {
          team: {
            select: { id: true, name: true, avatarUrl: true },
          },
        },
      },
      _count: {
        select: {
          projectProposals: true,
          tasks: true,
        },
      },
    },
    orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
  });

  return res.json({ success: true, data: organizations });
}

export async function createOrganization(req: Request, res: Response) {
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');

  const body = createOrgSchema.parse(req.body);
  const creatorId = req.userId;

  const org = await prisma.$transaction(async (tx) => {
    const created = await tx.organization.create({
      data: {
        name: body.name,
        description: body.description,
        createdById: creatorId,
        members: {
          create: {
            userId: creatorId,
            role: 'ADMIN',
          },
        },
        connectedTeams:
          body.teamIds && body.teamIds.length > 0
            ? {
                create: body.teamIds.map((teamId) => ({ teamId })),
              }
            : undefined,
      },
    });

    await createDefaultOrgRoles(created.id, tx);
    const adminRole = await tx.organizationRole.findFirst({
      where: { organizationId: created.id, system: 'ADMIN' },
      select: { id: true },
    });
    if (adminRole) {
      await tx.organizationMember.updateMany({
        where: { organizationId: created.id, userId: creatorId },
        data: { roleId: adminRole.id },
      });
    }

    return tx.organization.findUniqueOrThrow({
      where: { id: created.id },
      include: {
        members: {
          include: {
            user: {
              select: orgMemberUserSelect,
            },
            orgRole: {
              select: orgRoleSelect,
            },
          },
        },
        roles: {
          orderBy: { createdAt: 'asc' },
          include: { _count: { select: { members: true } } },
        },
        connectedTeams: {
          include: {
            team: {
              select: { id: true, name: true, avatarUrl: true },
            },
          },
        },
      },
    });
  });

  return res.status(201).json({ success: true, data: org });
}

export async function getOrganization(req: Request, res: Response) {
  const { id } = req.params;
  const membership = await requireOrgAccess(req, res, id);
  if (!membership) return;

  await backfillOrgRoles(id);

  const organization = await prisma.organization.findUnique({
    where: { id },
    include: {
      roles: {
        orderBy: { createdAt: 'asc' },
        include: { _count: { select: { members: true } } },
      },
      members: {
        include: {
          user: {
            select: orgMemberUserSelect,
          },
          orgRole: {
            select: orgRoleSelect,
          },
        },
        orderBy: { joinedAt: 'asc' },
      },
      connectedTeams: {
        include: {
          team: {
            select: {
              ...teamPublicSelect,
              members: {
                include: {
                  user: { select: { id: true, name: true, email: true, avatarUrl: true } },
                },
                orderBy: { joinedAt: 'asc' },
              },
              projects: {
                where: { status: 'ACTIVE' },
                select: {
                  id: true,
                  name: true,
                  status: true,
                  columns: {
                    orderBy: { order: 'asc' },
                    select: { id: true, name: true, color: true, order: true },
                  },
                },
                orderBy: { name: 'asc' },
              },
            },
          },
        },
      },
      projectProposals: {
        include: {
          team: { select: { id: true, name: true, avatarUrl: true } },
          createdBy: { select: { id: true, name: true, email: true } },
          approvedProject: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
      },
      tasks: {
        include: {
          ...assigneesInclude,
          project: {
            include: {
              team: { select: { id: true, name: true } },
            },
          },
          column: { select: { id: true, name: true, color: true } },
          createdBy: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
      },
    },
  });

  if (!organization) return sendError(res, 404, 'Organisasi tidak ditemukan');
  return res.json({
    success: true,
    data: {
      ...organization,
      tasks: organization.tasks.map((t) => withAssignees(t)),
    },
  });
}

export async function updateOrganization(req: Request, res: Response) {
  const { id } = req.params;
  const body = updateOrgSchema.parse(req.body);

  if (body.avatarUrl !== undefined && body.avatarUrl !== null && !AVATAR_RE.test(body.avatarUrl)) {
    return sendError(res, 422, 'URL avatar tidak valid');
  }

  const membership = await requireOrgAccess(
    req,
    res,
    id,
    'org.manage',
    'Hanya admin organisasi yang dapat mengubah info organisasi',
  );
  if (!membership) return;

  const updated = await prisma.organization.update({
    where: { id },
    data: {
      name: body.name,
      description: body.description,
      avatarUrl: body.avatarUrl,
    },
  });

  return res.json({ success: true, data: updated });
}

export async function deleteOrganization(req: Request, res: Response) {
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');
  const { id } = req.params;

  const org = await prisma.organization.findUnique({ where: { id } });
  if (!org) return sendError(res, 404, 'Organisasi tidak ditemukan');

  const membership = await ensureOrgMemberRole(id, req.userId);
  const canDelete =
    org.createdById === req.userId ||
    (membership && (membership.role === 'ADMIN' || membership.orgRole?.system === 'ADMIN'));
  if (!canDelete) {
    return sendError(res, 403, 'Hanya pembuat atau admin yang dapat menghapus organisasi');
  }

  await prisma.organization.delete({ where: { id } });
  return res.json({ success: true, message: 'Organisasi berhasil dihapus' });
}

export async function connectTeam(req: Request, res: Response) {
  const { id } = req.params;
  const parsed = connectTeamSchema.parse(req.body);

  const membership = await requireOrgAccess(
    req,
    res,
    id,
    'team.manage',
    'Anda tidak memiliki izin untuk mengelola tim organisasi',
  );
  if (!membership) return;

  const requestedIds = uniqIds([
    ...(parsed.teamIds ?? []),
    ...(parsed.teamId ? [parsed.teamId] : []),
  ]);
  if (requestedIds.length === 0) {
    return sendError(res, 422, 'Minimal satu tim harus dipilih');
  }

  const validTeams = await prisma.team.findMany({
    where: {
      id: { in: requestedIds },
      NOT: { id: { startsWith: 'personal-' } },
      members: { some: { userId: membership.userId } },
    },
    select: { id: true },
  });
  if (validTeams.length !== requestedIds.length) {
    return sendError(res, 404, 'Tim tidak ditemukan atau Anda bukan anggotanya');
  }

  const connections = await prisma.$transaction(
    requestedIds.map((teamId) =>
      prisma.organizationTeam.upsert({
        where: {
          organizationId_teamId: {
            organizationId: id,
            teamId,
          },
        },
        create: {
          organizationId: id,
          teamId,
        },
        update: {},
        include: {
          team: { select: teamPublicSelect },
        },
      }),
    ),
  );

  return res.json({
    success: true,
    data: parsed.teamIds !== undefined ? connections : connections[0],
  });
}

export async function disconnectTeam(req: Request, res: Response) {
  const { id, teamId } = req.params;

  const membership = await requireOrgAccess(
    req,
    res,
    id,
    'team.manage',
    'Anda tidak memiliki izin untuk memutuskan hubungan tim',
  );
  if (!membership) return;

  await prisma.organizationTeam.deleteMany({
    where: {
      organizationId: id,
      teamId,
    },
  });

  return res.json({ success: true, message: 'Tim berhasil diputuskan dari organisasi' });
}

export async function addMember(req: Request, res: Response) {
  const { id } = req.params;
  const body = addMemberSchema.parse(req.body);

  const membership = await requireOrgAccess(
    req,
    res,
    id,
    'member.manage',
    'Hanya admin organisasi yang dapat menambah anggota',
  );
  if (!membership) return;

  let lookupKind: 'email' | 'username';
  let targetUser;

  if (!body.identifier && !body.username && body.email) {
    const parsedEmail = parseMemberIdentifier(body.email);
    if (!parsedEmail.ok || parsedEmail.kind !== 'email') {
      return sendError(res, 422, 'Format email tidak valid');
    }
    lookupKind = 'email';
    targetUser = await findUserByParsedIdentifier(parsedEmail, prisma);
  } else {
    const rawIdentifier =
      body.identifier ?? (body.username ? `@${body.username.replace(/^@/, '')}` : '');
    const lookup = await findUserByMemberIdentifier(rawIdentifier, prisma);
    if (!lookup.ok) return sendError(res, 422, lookup.message);
    lookupKind = lookup.kind;
    targetUser = lookup.user;
  }

  if (!targetUser) {
    const notFoundMessage =
      lookupKind === 'email'
        ? 'Pengguna dengan email tersebut tidak ditemukan'
        : 'Pengguna dengan username tersebut tidak ditemukan';
    return sendError(res, 404, notFoundMessage);
  }

  const existing = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId: id,
        userId: targetUser.id,
      },
    },
  });
  if (existing) return sendError(res, 409, 'Pengguna sudah menjadi anggota organisasi');

  const defaultRoleId = await resolveDefaultMemberRoleId(id);
  const defaultRole = defaultRoleId
    ? await prisma.organizationRole.findUnique({
        where: { id: defaultRoleId },
        select: { system: true },
      })
    : null;

  const newMember = await prisma.organizationMember.create({
    data: {
      organizationId: id,
      userId: targetUser.id,
      role: defaultRole?.system === 'ADMIN' ? 'ADMIN' : 'MEMBER',
      roleId: defaultRoleId,
    },
    include: {
      user: {
        select: orgMemberUserSelect,
      },
      orgRole: {
        select: orgRoleSelect,
      },
    },
  });

  return res.status(201).json({ success: true, data: newMember });
}

export async function removeMember(req: Request, res: Response) {
  const { id, userId } = req.params;

  const membership = await requireOrgAccess(req, res, id);
  if (!membership) return;

  const org = await prisma.organization.findUnique({
    where: { id },
    select: { createdById: true },
  });
  if (!org) return sendError(res, 404, 'Organisasi tidak ditemukan');
  if (org.createdById === userId) {
    return sendError(res, 400, 'Tidak dapat mengeluarkan pembuat organisasi');
  }

  if (req.userId !== userId && !(await canOrg(req.userId, id, 'member.manage'))) {
    return sendError(res, 403, 'Tidak memiliki izin untuk mengeluarkan anggota ini');
  }

  await prisma.organizationMember.deleteMany({
    where: {
      organizationId: id,
      userId,
    },
  });

  return res.json({ success: true, message: 'Anggota berhasil dikeluarkan' });
}

// Mengajukan Project Baru ke Tim binaan (Status: PENDING)
export async function proposeProject(req: Request, res: Response) {
  const { id } = req.params;
  const body = proposeProjectSchema.parse(req.body);

  const membership = await requireOrgAccess(
    req,
    res,
    id,
    'proposal.create',
    'Anda tidak memiliki izin untuk mengusulkan project',
  );
  if (!membership) return;

  // Pastikan tim terhubung ke organisasi ini
  const connected = await prisma.organizationTeam.findUnique({
    where: {
      organizationId_teamId: {
        organizationId: id,
        teamId: body.teamId,
      },
    },
    include: {
      team: true,
      organization: true,
    },
  });
  if (!connected) {
    return sendError(res, 422, 'Tim yang dipilih tidak terhubung dengan organisasi ini');
  }

  const proposal = await prisma.projectProposal.create({
    data: {
      organizationId: id,
      teamId: body.teamId,
      createdById: membership.userId,
      name: body.name,
      description: body.description,
      status: 'PENDING',
    },
    include: {
      team: { select: { id: true, name: true } },
      organization: { select: { id: true, name: true } },
      createdBy: { select: { id: true, name: true, email: true } },
    },
  });

  // Notifikasi ke seluruh admin tim target
  const teamAdmins = await prisma.teamMember.findMany({
    where: { teamId: body.teamId, role: 'ADMIN' },
    select: { userId: true },
  });

  for (const admin of teamAdmins) {
    const notif = await prisma.notification.create({
      data: {
        userId: admin.userId,
        type: 'PROJECT_PROPOSAL',
        title: 'Usulan Project Baru',
        message: `Organisasi "${connected.organization.name}" mengusulkan project baru "${body.name}" untuk tim Anda.`,
      },
    });
    emitToUser(admin.userId, 'notification:new', notif);
  }

  return res.status(201).json({ success: true, data: proposal });
}

// Mengirim Task ke Project tim binaan (Status: PENDING approval di dalam project)
export async function sendTaskToProject(req: Request, res: Response) {
  const { id } = req.params;
  const body = sendTaskSchema.parse(req.body);

  const membership = await requireOrgAccess(
    req,
    res,
    id,
    'task.send',
    'Anda tidak memiliki izin untuk mengirim task',
  );
  if (!membership) return;

  const org = await prisma.organization.findUnique({ where: { id }, select: { name: true } });
  if (!org) return sendError(res, 404, 'Organisasi tidak ditemukan');

  const project = await prisma.project.findUnique({
    where: { id: body.projectId },
    include: { team: true },
  });
  if (!project) return sendError(res, 404, 'Project tidak ditemukan');

  // Pastikan tim tempat project berada terhubung ke organisasi ini
  const connected = await prisma.organizationTeam.findUnique({
    where: {
      organizationId_teamId: {
        organizationId: id,
        teamId: project.teamId,
      },
    },
  });
  if (!connected) {
    return sendError(res, 422, 'Project tidak berada dalam tim yang terhubung dengan organisasi ini');
  }

  // Validasi kolom tujuan jika dipilih, atau gunakan kolom pertama project
  let targetColumnId = body.columnId ?? null;
  if (targetColumnId) {
    const col = await prisma.boardColumn.findFirst({
      where: { id: targetColumnId, projectId: project.id },
      select: { id: true },
    });
    if (!col) return sendError(res, 422, 'Kolom tidak valid');
  } else {
    const firstCol = await prisma.boardColumn.findFirst({
      where: { projectId: project.id },
      orderBy: { order: 'asc' },
      select: { id: true },
    });
    if (!firstCol) return sendError(res, 422, 'Project belum memiliki kolom kanban');
    targetColumnId = firstCol.id;
  }

  // Validasi assignee agar hanya anggota tim tujuan yang dapat ditugaskan
  const requestedAssigneeIds = uniqIds(body.assigneeIds);
  if (requestedAssigneeIds.length > 0) {
    const teamMembers = await prisma.teamMember.findMany({
      where: { teamId: project.teamId, userId: { in: requestedAssigneeIds } },
      select: { userId: true },
    });
    if (teamMembers.length !== requestedAssigneeIds.length) {
      return sendError(res, 422, 'Sebagian anggota yang dipilih bukan anggota tim tujuan');
    }
  }

  // Buat task dengan approval: PENDING
  const task = await prisma.$transaction(async (tx) => {
    const last = await tx.task.findFirst({
      where: { projectId: project.id },
      orderBy: { number: 'desc' },
      select: { number: true },
    });

    return tx.task.create({
      data: {
        projectId: project.id,
        columnId: targetColumnId,
        number: (last?.number ?? 0) + 1,
        title: body.title,
        description: body.description,
        priority: body.priority,
        dueDate: body.dueDate ? new Date(body.dueDate) : null,
        approval: 'PENDING',
        createdById: membership.userId,
        organizationId: id,
        ...(requestedAssigneeIds.length > 0
          ? { assignees: { create: requestedAssigneeIds.map((userId) => ({ userId })) } }
          : {}),
      },
      include: {
        ...assigneesInclude,
        ...createdBySelect,
        ...columnSelect,
        project: { include: { team: { select: teamPublicSelect } } },
      },
    });
  });

  if (requestedAssigneeIds.length > 0) {
    await prisma.taskActivity.createMany({
      data: requestedAssigneeIds.map((targetUserId) => ({
        taskId: task.id,
        actorId: membership.userId,
        kind: 'ASSIGNED' as const,
        targetUserId,
      })),
    });
  }

  // Notifikasi ke seluruh admin tim / approver project
  const teamAdmins = await prisma.teamMember.findMany({
    where: { teamId: project.teamId, role: 'ADMIN' },
    select: { userId: true },
  });

  for (const admin of teamAdmins) {
    const notif = await prisma.notification.create({
      data: {
        userId: admin.userId,
        type: 'TASK_ASSIGNED',
        title: 'Task Baru Menunggu Persetujuan',
        message: `Organisasi "${org.name}" mengirim task "${task.title}" ke project "${project.name}".`,
      },
    });
    emitToUser(admin.userId, 'notification:new', notif);
  }

  return res.status(201).json({ success: true, data: withAssignees(task) });
}

// ===== Role custom & jabatan anggota organisasi =====

const orgRoleSchema = z.object({
  name: z.string().trim().min(1).max(30),
  permissions: z.array(z.enum(ORG_PERMISSIONS)).default([]),
});

const updateOrgRoleSchema = z.object({
  name: z.string().trim().min(1).max(30).optional(),
  permissions: z.array(z.enum(ORG_PERMISSIONS)).optional(),
});

const deleteOrgRoleSchema = z.object({
  targetRoleId: z.string().min(1).optional(),
});

const setOrgMemberRoleSchema = z.object({
  roleId: z.string().min(1),
});

function requireOrgRoleManage(req: Request, res: Response, orgId: string) {
  return requireOrgAccess(
    req,
    res,
    orgId,
    'role.manage',
    'Hanya yang berhak mengelola role yang bisa mengatur role',
  );
}

export async function listOrgRoles(req: Request, res: Response) {
  const { id } = req.params;
  const membership = await requireOrgAccess(req, res, id);
  if (!membership) return;

  await backfillOrgRoles(id);

  const roles = await prisma.organizationRole.findMany({
    where: { organizationId: id },
    orderBy: { createdAt: 'asc' },
    include: { _count: { select: { members: true } } },
  });
  return res.json({ success: true, data: roles });
}

export async function createOrgRole(req: Request, res: Response) {
  const { id } = req.params;
  const body = orgRoleSchema.parse(req.body);
  const membership = await requireOrgRoleManage(req, res, id);
  if (!membership) return;

  try {
    const role = await prisma.organizationRole.create({
      data: {
        organizationId: id,
        name: body.name,
        permissions: uniqIds(body.permissions),
      },
    });
    return res.status(201).json({ success: true, data: role });
  } catch (e: unknown) {
    if (isUniqueConflict(e)) {
      return sendError(res, 409, 'Nama role sudah dipakai di organisasi ini.');
    }
    throw e;
  }
}

export async function updateOrgRole(req: Request, res: Response) {
  const { id, roleId } = req.params;
  const body = updateOrgRoleSchema.parse(req.body);
  const membership = await requireOrgRoleManage(req, res, id);
  if (!membership) return;

  const existing = await prisma.organizationRole.findFirst({
    where: { id: roleId, organizationId: id },
  });
  if (!existing) return sendError(res, 404, 'Role tidak ditemukan');
  if (existing.system === 'ADMIN') {
    return sendError(res, 422, 'Role Admin bawaan tidak bisa diubah.');
  }

  try {
    const role = await prisma.organizationRole.update({
      where: { id: existing.id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.permissions !== undefined
          ? { permissions: uniqIds(body.permissions) }
          : {}),
      },
    });
    return res.json({ success: true, data: role });
  } catch (e: unknown) {
    if (isUniqueConflict(e)) {
      return sendError(res, 409, 'Nama role sudah dipakai di organisasi ini.');
    }
    throw e;
  }
}

export async function deleteOrgRole(req: Request, res: Response) {
  const { id, roleId } = req.params;
  const body = deleteOrgRoleSchema.parse(req.body ?? {});
  const membership = await requireOrgRoleManage(req, res, id);
  if (!membership) return;

  await backfillOrgRoles(id);

  const role = await prisma.organizationRole.findFirst({
    where: { id: roleId, organizationId: id },
  });
  if (!role) return sendError(res, 404, 'Role tidak ditemukan');
  if (role.system === 'ADMIN') {
    return sendError(res, 422, 'Role Admin bawaan tidak bisa dihapus.');
  }

  const assigned = await prisma.organizationMember.count({ where: { roleId: role.id } });
  if (assigned > 0) {
    if (!body.targetRoleId || body.targetRoleId === role.id) {
      return sendError(res, 422, `Role dipakai ${assigned} anggota. Pilih role pengganti.`);
    }
    const target = await prisma.organizationRole.findFirst({
      where: { id: body.targetRoleId, organizationId: id },
    });
    if (!target) return sendError(res, 422, 'Role pengganti tidak valid');
    const nextTeamRole = target.system === 'ADMIN' ? 'ADMIN' : 'MEMBER';
    await prisma.$transaction([
      prisma.organizationMember.updateMany({
        where: { roleId: role.id },
        data: { roleId: target.id, role: nextTeamRole },
      }),
      prisma.organizationRole.delete({ where: { id: role.id } }),
    ]);
    return res.json({ success: true, data: { id: role.id, movedCount: assigned } });
  }

  await prisma.organizationRole.delete({ where: { id: role.id } });
  return res.json({ success: true, data: { id: role.id, movedCount: 0 } });
}

export async function setOrgMemberRole(req: Request, res: Response) {
  const { id, userId } = req.params;
  const body = setOrgMemberRoleSchema.parse(req.body);
  const membership = await requireOrgRoleManage(req, res, id);
  if (!membership) return;

  const org = await prisma.organization.findUnique({
    where: { id },
    select: { id: true, createdById: true },
  });
  if (!org) return sendError(res, 404, 'Organisasi tidak ditemukan');
  if (org.createdById === userId) {
    return sendError(res, 400, 'Tidak dapat mengubah role pembuat organisasi');
  }
  if (req.userId === userId) {
    return sendError(res, 400, 'Tidak dapat mengubah role diri sendiri');
  }

  const targetRole = await prisma.organizationRole.findFirst({
    where: { id: body.roleId, organizationId: id },
  });
  if (!targetRole) return sendError(res, 422, 'Role tidak valid');

  const member = await prisma.organizationMember.findFirst({
    where: { organizationId: id, userId },
  });
  if (!member) return sendError(res, 404, 'Anggota tidak ditemukan di organisasi ini');

  const updated = await prisma.organizationMember.update({
    where: { id: member.id },
    data: {
      roleId: targetRole.id,
      role: targetRole.system === 'ADMIN' ? 'ADMIN' : 'MEMBER',
    },
    include: {
      user: { select: orgMemberUserSelect },
      orgRole: { select: orgRoleSelect },
    },
  });
  return res.json({ success: true, data: updated });
}
