-- Product enquiries are distinct per buyer, seller, and listing.
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "productId" TEXT;

DROP INDEX IF EXISTS "Conversation_buyerId_sellerId_key";
CREATE UNIQUE INDEX IF NOT EXISTS "Conversation_buyerId_sellerId_productId_key"
  ON "Conversation"("buyerId", "sellerId", "productId");

CREATE UNIQUE INDEX IF NOT EXISTS "Conversation_buyerId_sellerId_store_key"
  ON "Conversation"("buyerId", "sellerId")
  WHERE "productId" IS NULL;

CREATE INDEX IF NOT EXISTS "Conversation_productId_lastMessageAt_idx"
  ON "Conversation"("productId", "lastMessageAt");

ALTER TABLE "Conversation" DROP CONSTRAINT IF EXISTS "Conversation_productId_fkey";
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;
