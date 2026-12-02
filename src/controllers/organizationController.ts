import type { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { sendError } from '../lib/errors';
import { emitToUser } from '../lib/socket';
import { assigneesInclude, columnSelect, createdBySelect, uniqIds, withAssignees } from '../lib/taskAssignees';
import {
  findUserByMemberIdentifier,
  findUserByParsedIdentifier,
  parseMemberIdentifier,
} from '../lib/organizationMember';

const createOrgSchema = z.object({
  name: z.string().trim().min(1, 'Nama organisasi wajib diisi').max(60, 'Nama maksimal 60 karakter'),
  description: z.string().max(500).optional(),
  teamIds: z.array(z.string().min(1)).optional(),
});

const updateOrgSchema = z.object({
  name: z.string().trim().min(1, 'Nama organisasi wajib diisi').max(60).optional(),
  description: z.string().max(500).optional(),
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

// Helper: Cek apakah user adalah anggota organisasi
async function getOrgMembership(orgId: string, userId: string) {
  const membership = await prisma.organizationMember.findUnique({
    where: {
      organizationId_userId: {
        organizationId: orgId,
        userId,
      },
    },
  });
  return membership;
}

export async function listMyOrganizations(req: Request, res: Response) {
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');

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

  const org = await prisma.organization.create({
    data: {
      name: body.name,
      description: body.description,
      createdById: req.userId,
      members: {
        create: {
          userId: req.userId,
          role: 'ADMIN',
        },
      },
      connectedTeams: body.teamIds && body.teamIds.length > 0
        ? {
            create: body.teamIds.map((teamId) => ({ teamId })),
          }
        : undefined,
    },
    include: {
      members: {
        include: {
          user: {
            select: orgMemberUserSelect,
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
    },
  });

  return res.status(201).json({ success: true, data: org });
}

export async function getOrganization(req: Request, res: Response) {
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');
  const { id } = req.params;

  const membership = await getOrgMembership(id, req.userId);
  if (!membership) {
    const orgExists = await prisma.organization.findUnique({ where: { id } });
    if (!orgExists) return sendError(res, 404, 'Organisasi tidak ditemukan');
    return sendError(res, 403, 'Anda bukan anggota organisasi ini');
  }

  const organization = await prisma.organization.findUnique({
    where: { id },
    include: {
      members: {
        include: {
          user: {
            select: orgMemberUserSelect,
          },
        },
        orderBy: { joinedAt: 'asc' },
      },
      connectedTeams: {
        include: {
          team: {
            include: {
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
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');
  const { id } = req.params;
  const body = updateOrgSchema.parse(req.body);

  const membership = await getOrgMembership(id, req.userId);
  if (!membership || membership.role !== 'ADMIN') {
    return sendError(res, 403, 'Hanya admin organisasi yang dapat mengubah info organisasi');
  }

  const updated = await prisma.organization.update({
    where: { id },
    data: {
      name: body.name,
      description: body.description,
    },
  });

  return res.json({ success: true, data: updated });
}

export async function deleteOrganization(req: Request, res: Response) {
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');
  const { id } = req.params;

  const org = await prisma.organization.findUnique({ where: { id } });
  if (!org) return sendError(res, 404, 'Organisasi tidak ditemukan');

  const membership = await getOrgMembership(id, req.userId);
  if (!membership || (org.createdById !== req.userId && membership.role !== 'ADMIN')) {
    return sendError(res, 403, 'Hanya pembuat atau admin yang dapat menghapus organisasi');
  }

  await prisma.organization.delete({ where: { id } });
  return res.json({ success: true, message: 'Organisasi berhasil dihapus' });
}

export async function connectTeam(req: Request, res: Response) {
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');
  const { id } = req.params;
  const parsed = connectTeamSchema.parse(req.body);

  const membership = await getOrgMembership(id, req.userId);
  if (!membership) return sendError(res, 403, 'Bukan anggota organisasi ini');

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
      members: { some: { userId: req.userId } },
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
          team: true,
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
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');
  const { id, teamId } = req.params;

  const membership = await getOrgMembership(id, req.userId);
  if (!membership || membership.role !== 'ADMIN') {
    return sendError(res, 403, 'Hanya admin organisasi yang dapat memutuskan hubungan tim');
  }

  await prisma.organizationTeam.deleteMany({
    where: {
      organizationId: id,
      teamId,
    },
  });

  return res.json({ success: true, message: 'Tim berhasil diputuskan dari organisasi' });
}

export async function addMember(req: Request, res: Response) {
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');
  const { id } = req.params;
  const body = addMemberSchema.parse(req.body);

  const membership = await getOrgMembership(id, req.userId);
  if (!membership || membership.role !== 'ADMIN') {
    return sendError(res, 403, 'Hanya admin organisasi yang dapat menambah anggota');
  }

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

  const newMember = await prisma.organizationMember.create({
    data: {
      organizationId: id,
      userId: targetUser.id,
      role: 'MEMBER',
    },
    include: {
      user: {
        select: orgMemberUserSelect,
      },
    },
  });

  return res.status(201).json({ success: true, data: newMember });
}

export async function removeMember(req: Request, res: Response) {
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');
  const { id, userId } = req.params;

  const org = await prisma.organization.findUnique({ where: { id } });
  if (!org) return sendError(res, 404, 'Organisasi tidak ditemukan');
  if (org.createdById === userId) {
    return sendError(res, 400, 'Tidak dapat mengeluarkan pembuat organisasi');
  }

  const membership = await getOrgMembership(id, req.userId);
  if (!membership || (membership.role !== 'ADMIN' && req.userId !== userId)) {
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
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');
  const { id } = req.params;
  const body = proposeProjectSchema.parse(req.body);

  const membership = await getOrgMembership(id, req.userId);
  if (!membership) return sendError(res, 403, 'Bukan anggota organisasi ini');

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
      createdById: req.userId,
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
  if (!req.userId) return sendError(res, 401, 'Tidak terautentikasi');
  const { id } = req.params;
  const body = sendTaskSchema.parse(req.body);

  const membership = await getOrgMembership(id, req.userId);
  if (!membership) return sendError(res, 403, 'Bukan anggota organisasi ini');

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
        createdById: req.userId,
        organizationId: id,
        ...(requestedAssigneeIds.length > 0
          ? { assignees: { create: requestedAssigneeIds.map((userId) => ({ userId })) } }
          : {}),
      },
      include: {
        ...assigneesInclude,
        ...createdBySelect,
        ...columnSelect,
        project: { include: { team: true } },
      },
    });
  });

  if (requestedAssigneeIds.length > 0 && req.userId) {
    await prisma.taskActivity.createMany({
      data: requestedAssigneeIds.map((targetUserId) => ({
        taskId: task.id,
        actorId: req.userId!,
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
