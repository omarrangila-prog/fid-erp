-- Coffee roasting & batch costing (client spec, 13 Dec). Additive: new enums,
-- a new table, new nullable columns; batches.shipmentId and purchaseContractId
-- become optional for roasted (production) batches. No existing row changes.

-- CreateEnum
CREATE TYPE "CoffeeForm" AS ENUM ('GREEN', 'ROASTED');

-- CreateEnum
CREATE TYPE "RoastingStatus" AS ENUM ('IN_ROASTING', 'COMPLETED', 'CANCELLED');

-- AlterEnum
ALTER TYPE "JournalSourceType" ADD VALUE IF NOT EXISTS 'ROASTING';

-- AlterTable
ALTER TABLE "batches" ADD COLUMN     "producedCostLocal" DECIMAL(18,4),
ALTER COLUMN "shipmentId" DROP NOT NULL,
ALTER COLUMN "purchaseContractId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "coffee_items" ADD COLUMN     "form" "CoffeeForm" NOT NULL DEFAULT 'GREEN',
ADD COLUMN     "greenItemId" TEXT;

-- AlterTable
ALTER TABLE "expenses" ADD COLUMN     "roastingBatchId" TEXT;

-- CreateTable
CREATE TABLE "roasting_batches" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "roastingNumber" TEXT NOT NULL,
    "status" "RoastingStatus" NOT NULL DEFAULT 'IN_ROASTING',
    "sentDate" DATE NOT NULL,
    "completedDate" DATE,
    "greenBatchId" TEXT NOT NULL,
    "greenItemId" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "purchaseContractId" TEXT,
    "vendorId" TEXT,
    "inputKg" DECIMAL(18,3) NOT NULL,
    "lossKg" DECIMAL(18,3),
    "abnormalLossKg" DECIMAL(18,3) NOT NULL DEFAULT 0,
    "outputKg" DECIMAL(18,3),
    "greenCostPerKgLocal" DECIMAL(18,8) NOT NULL,
    "greenCostPerKgUsd" DECIMAL(18,8) NOT NULL,
    "greenCostLocal" DECIMAL(18,4) NOT NULL,
    "greenCostUsd" DECIMAL(18,4) NOT NULL,
    "chargesLocal" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "chargesUsd" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "abnormalLossLocal" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "abnormalLossUsd" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "roastedCostLocal" DECIMAL(18,4),
    "roastedCostUsd" DECIMAL(18,4),
    "roastedCostPerKgLocal" DECIMAL(18,8),
    "roastedCostPerKgUsd" DECIMAL(18,8),
    "roastedItemId" TEXT,
    "roastedBatchId" TEXT,
    "notes" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "roasting_batches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "roasting_batches_roastedBatchId_key" ON "roasting_batches"("roastedBatchId");

-- CreateIndex
CREATE INDEX "roasting_batches_companyId_status_idx" ON "roasting_batches"("companyId", "status");

-- CreateIndex
CREATE INDEX "roasting_batches_greenBatchId_idx" ON "roasting_batches"("greenBatchId");

-- CreateIndex
CREATE INDEX "roasting_batches_purchaseContractId_idx" ON "roasting_batches"("purchaseContractId");

-- CreateIndex
CREATE UNIQUE INDEX "roasting_batches_companyId_roastingNumber_key" ON "roasting_batches"("companyId", "roastingNumber");

-- AddForeignKey
ALTER TABLE "coffee_items" ADD CONSTRAINT "coffee_items_greenItemId_fkey" FOREIGN KEY ("greenItemId") REFERENCES "coffee_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_roastingBatchId_fkey" FOREIGN KEY ("roastingBatchId") REFERENCES "roasting_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roasting_batches" ADD CONSTRAINT "roasting_batches_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roasting_batches" ADD CONSTRAINT "roasting_batches_greenBatchId_fkey" FOREIGN KEY ("greenBatchId") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roasting_batches" ADD CONSTRAINT "roasting_batches_greenItemId_fkey" FOREIGN KEY ("greenItemId") REFERENCES "coffee_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roasting_batches" ADD CONSTRAINT "roasting_batches_roastedItemId_fkey" FOREIGN KEY ("roastedItemId") REFERENCES "coffee_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roasting_batches" ADD CONSTRAINT "roasting_batches_roastedBatchId_fkey" FOREIGN KEY ("roastedBatchId") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roasting_batches" ADD CONSTRAINT "roasting_batches_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roasting_batches" ADD CONSTRAINT "roasting_batches_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roasting_batches" ADD CONSTRAINT "roasting_batches_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
