ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "adminRoleId" TEXT;
CREATE INDEX IF NOT EXISTS "User_adminRoleId_idx" ON "User"("adminRoleId");
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'User_adminRoleId_fkey'
  ) THEN
    ALTER TABLE "User"
      ADD CONSTRAINT "User_adminRoleId_fkey"
      FOREIGN KEY ("adminRoleId") REFERENCES "AdminRole"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
