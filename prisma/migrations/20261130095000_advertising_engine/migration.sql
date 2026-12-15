CREATE TABLE "AdvertisingWallet" (
  "id" TEXT NOT NULL,
  "sellerId" TEXT NOT NULL,
  "balance" DECIMAL(15,2) NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'NGN',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AdvertisingWallet_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdvertisingWallet_sellerId_key" ON "AdvertisingWallet"("sellerId");
ALTER TABLE "AdvertisingWallet" ADD CONSTRAINT "AdvertisingWallet_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES "Seller"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AdvertisingCampaign" (
  "id" TEXT NOT NULL,
  "sellerId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "approvalStatus" TEXT NOT NULL DEFAULT 'NOT_REQUIRED',
  "productId" TEXT,
  "categoryId" TEXT,
  "targetUrl" TEXT,
  "creativeUrl" TEXT,
  "headline" TEXT,
  "description" TEXT,
  "ctaText" TEXT,
  "packageCode" TEXT,
  "price" DECIMAL(15,2) NOT NULL,
  "cpcRate" DECIMAL(15,2) NOT NULL DEFAULT 50,
  "dailyBudget" DECIMAL(15,2) NOT NULL DEFAULT 0,
  "totalSpent" DECIMAL(15,2) NOT NULL DEFAULT 0,
  "balance" DECIMAL(15,2) NOT NULL DEFAULT 0,
  "startAt" TIMESTAMP(3),
  "endAt" TIMESTAMP(3),
  "paymentReference" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AdvertisingCampaign_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdvertisingCampaign_paymentReference_key" ON "AdvertisingCampaign"("paymentReference");
CREATE INDEX "AdvertisingCampaign_sellerId_status_createdAt_idx" ON "AdvertisingCampaign"("sellerId","status","createdAt");
CREATE INDEX "AdvertisingCampaign_type_status_startAt_endAt_idx" ON "AdvertisingCampaign"("type","status","startAt","endAt");
CREATE INDEX "AdvertisingCampaign_categoryId_status_startAt_endAt_idx" ON "AdvertisingCampaign"("categoryId","status","startAt","endAt");
ALTER TABLE "AdvertisingCampaign" ADD CONSTRAINT "AdvertisingCampaign_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES "Seller"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AdvertisingLedgerEntry" (
  "id" TEXT NOT NULL,
  "walletId" TEXT,
  "campaignId" TEXT,
  "sellerId" TEXT NOT NULL,
  "entryType" TEXT NOT NULL,
  "direction" TEXT NOT NULL,
  "amount" DECIMAL(15,2) NOT NULL,
  "reference" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdvertisingLedgerEntry_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdvertisingLedgerEntry_idempotencyKey_key" ON "AdvertisingLedgerEntry"("idempotencyKey");
CREATE INDEX "AdvertisingLedgerEntry_sellerId_createdAt_idx" ON "AdvertisingLedgerEntry"("sellerId","createdAt");
CREATE INDEX "AdvertisingLedgerEntry_campaignId_createdAt_idx" ON "AdvertisingLedgerEntry"("campaignId","createdAt");
ALTER TABLE "AdvertisingLedgerEntry" ADD CONSTRAINT "AdvertisingLedgerEntry_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "AdvertisingWallet"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AdvertisingLedgerEntry" ADD CONSTRAINT "AdvertisingLedgerEntry_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "AdvertisingCampaign"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "AdvertisingEvent" (
  "id" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "visitorKey" TEXT,
  "userId" TEXT,
  "valid" BOOLEAN NOT NULL DEFAULT true,
  "billed" DECIMAL(15,2) NOT NULL DEFAULT 0,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdvertisingEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdvertisingEvent_campaignId_eventType_visitorKey_key" ON "AdvertisingEvent"("campaignId","eventType","visitorKey");
CREATE INDEX "AdvertisingEvent_campaignId_eventType_createdAt_idx" ON "AdvertisingEvent"("campaignId","eventType","createdAt");
ALTER TABLE "AdvertisingEvent" ADD CONSTRAINT "AdvertisingEvent_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "AdvertisingCampaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
