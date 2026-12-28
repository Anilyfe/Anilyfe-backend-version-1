ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'DEVELOPER';

DO $$ BEGIN
  CREATE TYPE "SecuritySeverity" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "SecurityEvent" (
  "id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "severity" "SecuritySeverity" NOT NULL,
  "ip" TEXT NOT NULL,
  "userId" TEXT,
  "role" TEXT,
  "path" TEXT NOT NULL,
  "method" TEXT NOT NULL,
  "userAgent" TEXT,
  "payloadSnippet" TEXT,
  "handled" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SecurityEvent_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "BlockedIp" (
  "id" TEXT NOT NULL,
  "ip" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3),
  "permanent" BOOLEAN NOT NULL DEFAULT false,
  "allowlisted" BOOLEAN NOT NULL DEFAULT false,
  "repeatCount" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BlockedIp_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BlockedIp_ip_key" UNIQUE ("ip")
);

CREATE INDEX IF NOT EXISTS "SecurityEvent_severity_createdAt_idx" ON "SecurityEvent"("severity", "createdAt");
CREATE INDEX IF NOT EXISTS "SecurityEvent_ip_createdAt_idx" ON "SecurityEvent"("ip", "createdAt");
CREATE INDEX IF NOT EXISTS "SecurityEvent_type_createdAt_idx" ON "SecurityEvent"("type", "createdAt");
CREATE INDEX IF NOT EXISTS "SecurityEvent_handled_createdAt_idx" ON "SecurityEvent"("handled", "createdAt");
CREATE INDEX IF NOT EXISTS "SecurityEvent_userId_createdAt_idx" ON "SecurityEvent"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "BlockedIp_expiresAt_idx" ON "BlockedIp"("expiresAt");
CREATE INDEX IF NOT EXISTS "BlockedIp_permanent_idx" ON "BlockedIp"("permanent");

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "passwordResetCodeHash" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "passwordResetCodeExpiresAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "passwordResetAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "totpSecretEncrypted" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "totpEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "totpBackupCodes" JSONB;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "mustChangePassword" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "AdminRole" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AdminRole_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AdminRole_name_key" UNIQUE ("name")
);

CREATE TABLE IF NOT EXISTS "Permission" (
  "id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "description" TEXT,
  CONSTRAINT "Permission_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Permission_key_key" UNIQUE ("key")
);

CREATE TABLE IF NOT EXISTS "RolePermission" (
  "roleId" TEXT NOT NULL,
  "permissionId" TEXT NOT NULL,
  CONSTRAINT "RolePermission_pkey" PRIMARY KEY ("roleId","permissionId"),
  CONSTRAINT "RolePermission_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "AdminRole"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "RolePermission_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "AdminLoginHistory" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "success" BOOLEAN NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdminLoginHistory_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "RolePermission_permissionId_idx" ON "RolePermission"("permissionId");
CREATE INDEX IF NOT EXISTS "AdminLoginHistory_userId_createdAt_idx" ON "AdminLoginHistory"("userId","createdAt");
CREATE INDEX IF NOT EXISTS "AdminLoginHistory_success_createdAt_idx" ON "AdminLoginHistory"("success","createdAt");
CREATE TABLE IF NOT EXISTS "SearchAlias" (
  "id" TEXT NOT NULL,
  "term" TEXT NOT NULL,
  "alias" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SearchAlias_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SearchAlias_term_alias_key" UNIQUE ("term","alias")
);
CREATE INDEX IF NOT EXISTS "SearchAlias_term_active_idx" ON "SearchAlias"("term","active");
CREATE INDEX IF NOT EXISTS "SearchAlias_alias_active_idx" ON "SearchAlias"("alias","active");

CREATE TABLE IF NOT EXISTS "GateSetting" (
  "id" TEXT NOT NULL,
  "gate" TEXT NOT NULL,
  "secretPath" TEXT NOT NULL,
  "passphraseHash" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "updatedBy" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "GateSetting_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GateSetting_gate_key" UNIQUE ("gate")
);
CREATE INDEX IF NOT EXISTS "GateSetting_gate_version_idx" ON "GateSetting"("gate","version");

CREATE TABLE IF NOT EXISTS "LoginLock" (
  "id" TEXT NOT NULL,
  "lockKey" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "LoginLock_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LoginLock_lockKey_key" UNIQUE ("lockKey")
);
CREATE INDEX IF NOT EXISTS "LoginLock_expiresAt_idx" ON "LoginLock"("expiresAt");

CREATE TABLE IF NOT EXISTS "RecoveryRequest" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "note" TEXT,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "handledById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "RecoveryRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "RecoveryRequest_status_createdAt_idx" ON "RecoveryRequest"("status","createdAt");
CREATE INDEX IF NOT EXISTS "RecoveryRequest_email_createdAt_idx" ON "RecoveryRequest"("email","createdAt");
