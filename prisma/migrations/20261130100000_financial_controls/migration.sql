ALTER TABLE "Refund"
  ADD COLUMN "provider" TEXT NOT NULL DEFAULT 'PAYSTACK',
  ADD COLUMN "providerReference" TEXT,
  ADD COLUMN "providerPayload" JSONB,
  ADD COLUMN "processedAt" TIMESTAMP(3),
  ADD COLUMN "processedByUserId" TEXT;

CREATE UNIQUE INDEX "Refund_providerReference_key" ON "Refund"("providerReference");

CREATE TABLE "SellerPaymentReserve" (
  "id" TEXT NOT NULL,
  "sellerId" TEXT NOT NULL,
  "orderId" TEXT,
  "percentage" DECIMAL(5,2) NOT NULL,
  "amount" DECIMAL(15,2) NOT NULL,
  "holdingDays" INTEGER NOT NULL DEFAULT 30,
  "releaseAt" TIMESTAMP(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "reason" TEXT NOT NULL,
  "adminNote" TEXT,
  "createdByAdminId" TEXT NOT NULL,
  "releasedByAdminId" TEXT,
  "releasedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SellerPaymentReserve_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Chargeback" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "paymentReference" TEXT NOT NULL,
  "amount" DECIMAL(15,2) NOT NULL,
  "reason" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "providerStatus" TEXT,
  "responseDeadlineAt" TIMESTAMP(3),
  "evidence" JSONB,
  "resolution" TEXT,
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Chargeback_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Chargeback_orderId_paymentReference_key" ON "Chargeback"("orderId","paymentReference");
CREATE INDEX "Chargeback_status_responseDeadlineAt_idx" ON "Chargeback"("status","responseDeadlineAt");

CREATE TABLE "SellerNegativeBalance" (
  "id" TEXT NOT NULL,
  "sellerId" TEXT NOT NULL,
  "orderId" TEXT,
  "chargebackId" TEXT,
  "amount" DECIMAL(15,2) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'OUTSTANDING',
  "reason" TEXT NOT NULL,
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SellerNegativeBalance_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SellerPaymentReserve_sellerId_status_releaseAt_idx" ON "SellerPaymentReserve"("sellerId","status","releaseAt");
CREATE INDEX "SellerPaymentReserve_orderId_status_idx" ON "SellerPaymentReserve"("orderId","status");
CREATE INDEX "SellerNegativeBalance_sellerId_status_createdAt_idx" ON "SellerNegativeBalance"("sellerId","status","createdAt");

ALTER TABLE "SellerPaymentReserve"
  ADD CONSTRAINT "SellerPaymentReserve_sellerId_fkey"
  FOREIGN KEY ("sellerId") REFERENCES "Seller"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SellerNegativeBalance"
  ADD CONSTRAINT "SellerNegativeBalance_sellerId_fkey"
  FOREIGN KEY ("sellerId") REFERENCES "Seller"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'BUYER_CONFIRMED';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'AUTO_CONFIRMED';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'DISPUTE_PENDING';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'COMPLETED';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'PARTIALLY_REFUNDED';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'CHARGEBACK_PENDING';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'CHARGEBACK_WON';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'CHARGEBACK_LOST';

CREATE TABLE "BuyerReview" (
  "id" TEXT NOT NULL,
  "buyerId" TEXT NOT NULL,
  "sellerId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "rating" INTEGER NOT NULL,
  "body" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BuyerReview_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BuyerReview_buyerId_sellerId_orderId_key" ON "BuyerReview"("buyerId","sellerId","orderId");
CREATE INDEX "BuyerReview_buyerId_createdAt_idx" ON "BuyerReview"("buyerId","createdAt");
CREATE INDEX "BuyerReview_sellerId_createdAt_idx" ON "BuyerReview"("sellerId","createdAt");
