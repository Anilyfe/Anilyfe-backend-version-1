ALTER TABLE "User"
  ADD COLUMN "adminPermissions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "User" AS u
SET "adminPermissions" = COALESCE((
  SELECT array_agg(p."key")
  FROM "RolePermission" AS rp
  JOIN "Permission" AS p ON p."id" = rp."permissionId"
  WHERE rp."roleId" = u."adminRoleId"
), ARRAY[]::TEXT[])
WHERE u."role" = 'ADMIN' AND u."adminRoleId" IS NOT NULL;

UPDATE "User"
SET "authVersion" = "authVersion" + 1
WHERE "role" IN ('ADMIN', 'SUPER_ADMIN', 'DEVELOPER');

UPDATE "User"
SET "role" = 'ADMIN',
    "adminRoleId" = NULL,
    "adminPermissions" = ARRAY['developer.monitoring']::TEXT[]
WHERE "role" = 'DEVELOPER';

CREATE TABLE "AdminInvitation" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "permissionKeys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "invitedByUserId" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "acceptedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdminInvitation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AdminInvitation_tokenHash_key" ON "AdminInvitation"("tokenHash");
CREATE INDEX "AdminInvitation_email_status_expiresAt_idx" ON "AdminInvitation"("email", "status", "expiresAt");
CREATE INDEX "AdminInvitation_invitedByUserId_createdAt_idx" ON "AdminInvitation"("invitedByUserId", "createdAt");
ALTER TABLE "AdminInvitation"
  ADD CONSTRAINT "AdminInvitation_invitedByUserId_fkey"
  FOREIGN KEY ("invitedByUserId") REFERENCES "User"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
