-- Role custom per organisasi + referensi roleId pada anggota organisasi
CREATE TABLE "organization_roles" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "system" TEXT,
  "permissions" TEXT[] NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "organization_roles_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "organization_roles_organizationId_name_key" ON "organization_roles"("organizationId", "name");

ALTER TABLE "organization_roles" ADD CONSTRAINT "organization_roles_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "organization_members" ADD COLUMN "roleId" TEXT;

CREATE INDEX "organization_members_organizationId_idx" ON "organization_members"("organizationId");

ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "organization_roles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: 3 role bawaan (Admin, Asisten, Member) per organisasi yang sudah ada
INSERT INTO "organization_roles" ("id", "organizationId", "name", "system", "permissions", "createdAt")
SELECT gen_random_uuid(), o."id", v."name", v."system", v."permissions", CURRENT_TIMESTAMP
FROM "organizations" o CROSS JOIN (VALUES
  ('Admin', 'ADMIN', '{proposal.create,task.send,team.manage,member.manage,org.manage,role.manage}'::text[]),
  ('Asisten', NULL, '{proposal.create,task.send,team.manage,member.manage}'::text[]),
  ('Member', NULL, '{}'::text[])
) AS v("name", "system", "permissions");

-- Backfill: tautkan anggota organisasi yang sudah ada ke role Admin atau Member
UPDATE "organization_members" om
SET "roleId" = r."id"
FROM "organization_roles" r
WHERE r."organizationId" = om."organizationId"
  AND r."name" = CASE WHEN om."role"::text = 'ADMIN' THEN 'Admin' ELSE 'Member' END;
