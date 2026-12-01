import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { prisma } from './prisma';
import { connectTeam, getOrganization, sendTaskToProject } from '../controllers/organizationController';
import { listMyTeams } from '../controllers/teamController';
import { addAttachment } from '../controllers/taskController';

function mockRes() {
  let statusCode = 200;
  let body: any = null;
  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(data: any) {
      body = data;
      return this;
    },
  };
  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
  };
}

after(async () => {
  await prisma.$disconnect();
});

test('connectTeam supports multi-select teamIds, listMyTeams exposes active projects, and getOrganization includes team members & project columns', async () => {
  const uid = randomUUID();
  const orgAdmin = await prisma.user.create({
    data: { email: `org-admin-${uid}@example.test`, name: 'Org Admin' },
  });
  const teamMemberUser = await prisma.user.create({
    data: { email: `team-mem-${uid}@example.test`, name: 'Team Member' },
  });

  const team1 = await prisma.team.create({
    data: {
      name: `Team Satu ${uid}`,
      members: {
        create: [
          { userId: orgAdmin.id, role: 'ADMIN' },
          { userId: teamMemberUser.id, role: 'MEMBER' },
        ],
      },
      projects: {
        create: {
          name: 'Project Aktif 1',
          status: 'ACTIVE',
          columns: {
            create: [
              { name: 'To Do', color: '#8A8F98', order: 0 },
              { name: 'Doing', color: '#0090FF', order: 1 },
            ],
          },
        },
      },
    },
  });

  const team2 = await prisma.team.create({
    data: {
      name: `Team Dua ${uid}`,
      members: {
        create: [{ userId: orgAdmin.id, role: 'ADMIN' }],
      },
    },
  });

  const personalTeam = await prisma.team.create({
    data: {
      id: `personal-${uid}`,
      name: `Personal ${uid}`,
      members: { create: [{ userId: orgAdmin.id, role: 'ADMIN' }] },
    },
  });

  const org = await prisma.organization.create({
    data: {
      name: `Org ${uid}`,
      createdById: orgAdmin.id,
      members: { create: [{ userId: orgAdmin.id, role: 'ADMIN' }] },
    },
  });

  try {
    // 1. Reject connecting personal team
    const personalRes = mockRes();
    await connectTeam(
      { userId: orgAdmin.id, params: { id: org.id }, body: { teamIds: [personalTeam.id] } } as any,
      personalRes.res,
    );
    assert.equal(personalRes.statusCode, 404);

    // 2. Connect team1 and team2 together in a single batch call
    const batchRes = mockRes();
    await connectTeam(
      { userId: orgAdmin.id, params: { id: org.id }, body: { teamIds: [team1.id, team2.id] } } as any,
      batchRes.res,
    );
    assert.equal(batchRes.statusCode, 200);
    assert.equal(batchRes.body?.success, true);
    assert.equal(Array.isArray(batchRes.body?.data), true);
    assert.equal(batchRes.body?.data.length, 2);

    // 3. listMyTeams exposes active projects
    const teamsRes = mockRes();
    await listMyTeams({ userId: orgAdmin.id } as any, teamsRes.res);
    assert.equal(teamsRes.statusCode, 200);
    const listedT1 = teamsRes.body?.data?.find((t: any) => t.id === team1.id);
    assert.ok(listedT1);
    assert.equal(listedT1.projects?.length, 1);

    // 4. getOrganization exposes members and ordered columns per project
    const orgRes = mockRes();
    await getOrganization({ userId: orgAdmin.id, params: { id: org.id } } as any, orgRes.res);
    assert.equal(orgRes.statusCode, 200);
    const conn1 = orgRes.body?.data?.connectedTeams?.find((ct: any) => ct.teamId === team1.id);
    assert.ok(conn1);
    assert.equal(conn1.team.members?.length, 2);
    assert.equal(conn1.team.projects?.[0]?.columns?.length, 2);
    assert.equal(conn1.team.projects?.[0]?.columns?.[1]?.name, 'Doing');
  } finally {
    await prisma.notification.deleteMany({ where: { userId: { in: [orgAdmin.id, teamMemberUser.id] } } }).catch(() => {});
    await prisma.organization.deleteMany({ where: { id: org.id } }).catch(() => {});
    await prisma.team.deleteMany({ where: { id: { in: [team1.id, team2.id, personalTeam.id] } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: [orgAdmin.id, teamMemberUser.id] } } }).catch(() => {});
  }
});

test('sendTaskToProject supports target columnId and team assigneeIds while staying PENDING, and addAttachment allows pending org proposer', async () => {
  const uid = randomUUID();
  const orgSender = await prisma.user.create({
    data: { email: `org-sender-${uid}@example.test`, name: 'Org Sender' },
  });
  const teamAdmin = await prisma.user.create({
    data: { email: `team-admin-${uid}@example.test`, name: 'Team Admin' },
  });
  const teamWorker = await prisma.user.create({
    data: { email: `team-worker-${uid}@example.test`, name: 'Team Worker' },
  });
  const outsider = await prisma.user.create({
    data: { email: `outsider-${uid}@example.test`, name: 'Outsider' },
  });

  const team = await prisma.team.create({
    data: {
      name: `Target Team ${uid}`,
      members: {
        create: [
          { userId: teamAdmin.id, role: 'ADMIN' },
          { userId: teamWorker.id, role: 'MEMBER' },
        ],
      },
    },
  });

  const project = await prisma.project.create({
    data: {
      teamId: team.id,
      name: 'Target Project',
      columns: {
        create: [
          { name: 'Backlog', color: '#8A8F98', order: 0 },
          { name: 'In Progress', color: '#0090FF', order: 1 },
        ],
      },
    },
    include: { columns: { orderBy: { order: 'asc' } } },
  });

  const otherProject = await prisma.project.create({
    data: {
      teamId: team.id,
      name: 'Other Project',
      columns: { create: [{ name: 'Todo', color: '#8A8F98', order: 0 }] },
    },
    include: { columns: true },
  });

  const org = await prisma.organization.create({
    data: {
      name: `Org Sender Org ${uid}`,
      createdById: orgSender.id,
      members: { create: [{ userId: orgSender.id, role: 'ADMIN' }] },
      connectedTeams: { create: [{ teamId: team.id }] },
    },
  });

  try {
    // 1. Reject non-member of target team in assigneeIds
    const badAssigneeRes = mockRes();
    await sendTaskToProject(
      {
        userId: orgSender.id,
        params: { id: org.id },
        body: {
          projectId: project.id,
          title: 'Invalid Assignee Task',
          assigneeIds: [outsider.id],
        },
      } as any,
      badAssigneeRes.res,
    );
    assert.equal(badAssigneeRes.statusCode, 422);

    // 2. Reject columnId from another project
    const badColumnRes = mockRes();
    await sendTaskToProject(
      {
        userId: orgSender.id,
        params: { id: org.id },
        body: {
          projectId: project.id,
          columnId: otherProject.columns[0].id,
          title: 'Invalid Column Task',
        },
      } as any,
      badColumnRes.res,
    );
    assert.equal(badColumnRes.statusCode, 422);

    // 3. Valid task with chosen columnId and assigneeIds
    const targetCol = project.columns[1];
    const sendRes = mockRes();
    await sendTaskToProject(
      {
        userId: orgSender.id,
        params: { id: org.id },
        body: {
          projectId: project.id,
          columnId: targetCol.id,
          title: 'Buat Desain Banner',
          description: 'Untuk acara organisasi',
          priority: 'HIGH',
          dueDate: '2026-12-15T00:00:00.000Z',
          assigneeIds: [teamWorker.id],
        },
      } as any,
      sendRes.res,
    );

    assert.equal(sendRes.statusCode, 201);
    const createdTask = sendRes.body?.data;
    assert.ok(createdTask?.id);
    assert.equal(createdTask.approval, 'PENDING');
    assert.equal(createdTask.columnId, targetCol.id);
    assert.deepEqual(
      createdTask.assignees?.map((a: any) => a.id),
      [teamWorker.id],
    );

    // Verify ASSIGNED activity recorded
    const activities = await prisma.taskActivity.findMany({
      where: { taskId: createdTask.id },
    });
    assert.equal(activities.length, 1);
    assert.equal(activities[0].kind, 'ASSIGNED');
    assert.equal(activities[0].targetUserId, teamWorker.id);

    // 4. Org sender (non-team member) can upload attachment while PENDING
    const attachRes = mockRes();
    await addAttachment(
      {
        userId: orgSender.id,
        params: { taskId: createdTask.id },
        body: {
          filename: 'brief.pdf',
          mimeType: 'application/pdf',
          size: 128,
          dataUrl: 'data:application/pdf;base64,JVBERi0xLjQ=',
        },
      } as any,
      attachRes.res,
    );
    assert.equal(attachRes.statusCode, 201);

    // 5. Outsider still rejected with 403
    const outsiderAttachRes = mockRes();
    await addAttachment(
      {
        userId: outsider.id,
        params: { taskId: createdTask.id },
        body: {
          filename: 'evil.txt',
          mimeType: 'text/plain',
          size: 10,
          dataUrl: 'data:text/plain;base64,aGVsbG8=',
        },
      } as any,
      outsiderAttachRes.res,
    );
    assert.equal(outsiderAttachRes.statusCode, 403);
  } finally {
    await prisma.notification
      .deleteMany({ where: { userId: { in: [orgSender.id, teamAdmin.id, teamWorker.id, outsider.id] } } })
      .catch(() => {});
    await prisma.organization.deleteMany({ where: { id: org.id } }).catch(() => {});
    await prisma.team.deleteMany({ where: { id: team.id } }).catch(() => {});
    await prisma.user
      .deleteMany({ where: { id: { in: [orgSender.id, teamAdmin.id, teamWorker.id, outsider.id] } } })
      .catch(() => {});
  }
});
