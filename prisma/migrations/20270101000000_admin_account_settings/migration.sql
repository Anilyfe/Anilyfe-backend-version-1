ALTER TABLE "User"
  ADD COLUMN "isPrimaryOwner" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "username" TEXT,
  ADD COLUMN "bio" TEXT,
  ADD COLUMN "adminPreferences" JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE UNIQUE INDEX "User_username_key" ON "User"("username");
CREATE INDEX "User_isPrimaryOwner_idx" ON "User"("isPrimaryOwner");
CREATE UNIQUE INDEX "User_single_primary_owner_idx"
  ON "User"("isPrimaryOwner")
  WHERE "isPrimaryOwner" = true;

UPDATE "User"
SET "isPrimaryOwner" = true
WHERE "id" = (
  SELECT "id"
  FROM "User"
  WHERE "role" = 'SUPER_ADMIN'
  ORDER BY "createdAt" ASC, "id" ASC
  LIMIT 1
);

CREATE TABLE "AdminSession" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "authVersion" INTEGER NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  CONSTRAINT "AdminSession_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AdminSession_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "AdminSession_userId_revokedAt_expiresAt_idx"
  ON "AdminSession"("userId", "revokedAt", "expiresAt");
CREATE INDEX "AdminSession_lastSeenAt_idx" ON "AdminSession"("lastSeenAt");
