ALTER TABLE "Product"
ADD COLUMN "moderationFlags" JSONB;

ALTER TABLE "WithdrawalRequest"
ADD COLUMN "coApprovedByUserId" TEXT,
ADD COLUMN "coApprovedAt" TIMESTAMP(3),
ADD COLUMN "approvedByUserId" TEXT,
ADD COLUMN "approvedAt" TIMESTAMP(3);

ALTER TABLE "WithdrawalRequest"
ADD CONSTRAINT "WithdrawalRequest_coApprovedByUserId_fkey"
FOREIGN KEY ("coApprovedByUserId") REFERENCES "User"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "WithdrawalRequest"
ADD CONSTRAINT "WithdrawalRequest_approvedByUserId_fkey"
FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "SellerListingEvent" (
  "id" TEXT NOT NULL,
  "sellerId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SellerListingEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SellerListingEvent_sellerId_createdAt_idx"
ON "SellerListingEvent"("sellerId", "createdAt");

ALTER TABLE "SellerListingEvent"
ADD CONSTRAINT "SellerListingEvent_sellerId_fkey"
FOREIGN KEY ("sellerId") REFERENCES "Seller"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "Category" ("id", "name", "slug", "active")
VALUES
  ('default_category_collectibles', 'Collectibles', 'collectibles', true),
  ('default_category_accessories', 'Accessories', 'accessories', true),
  ('default_category_figures', 'Figures', 'figures', true),
  ('default_category_manga', 'Manga & Books', 'manga-books', true),
  ('default_category_art', 'Wall Arts', 'wall-arts', true),
  ('default_category_apparel', 'Apparel', 'apparel', true),
  ('default_category_gaming', 'Gaming Products', 'gaming-products', true)
ON CONFLICT ("name") DO NOTHING;
