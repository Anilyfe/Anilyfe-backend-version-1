ALTER TABLE "Announcement"
  ADD COLUMN "title" TEXT,
  ADD COLUMN "category" TEXT NOT NULL DEFAULT 'IMPORTANT_NOTICE',
  ADD COLUMN "targetAudience" TEXT NOT NULL DEFAULT 'ALL',
  ADD COLUMN "frequency" TEXT NOT NULL DEFAULT 'ONCE',
  ADD COLUMN "customIntervalHours" INTEGER,
  ADD COLUMN "ctaText" TEXT;

CREATE TABLE "AnnouncementView" (
  "id" TEXT NOT NULL,
  "announcementId" TEXT NOT NULL,
  "userId" TEXT,
  "visitorKey" TEXT,
  "viewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AnnouncementView_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AnnouncementClick" (
  "id" TEXT NOT NULL,
  "announcementId" TEXT NOT NULL,
  "userId" TEXT,
  "visitorKey" TEXT,
  "clickedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AnnouncementClick_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AnnouncementView_announcementId_viewedAt_idx" ON "AnnouncementView"("announcementId", "viewedAt");
CREATE INDEX "AnnouncementClick_announcementId_clickedAt_idx" ON "AnnouncementClick"("announcementId", "clickedAt");

ALTER TABLE "AnnouncementView"
  ADD CONSTRAINT "AnnouncementView_announcementId_fkey"
  FOREIGN KEY ("announcementId") REFERENCES "Announcement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AnnouncementClick"
  ADD CONSTRAINT "AnnouncementClick_announcementId_fkey"
  FOREIGN KEY ("announcementId") REFERENCES "Announcement"("id") ON DELETE CASCADE ON UPDATE CASCADE;
