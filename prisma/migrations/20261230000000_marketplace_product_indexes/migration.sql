CREATE INDEX IF NOT EXISTS "Product_sellerId_status_createdAt_idx" ON "Product"("sellerId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "Product_status_createdAt_idx" ON "Product"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "ProductImage_productId_sortOrder_idx" ON "ProductImage"("productId", "sortOrder");
