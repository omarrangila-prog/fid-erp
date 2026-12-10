-- KG loss: coffee weight lost in transit or store. Additive only: a new enum,
-- a new journal source type and a new table; no existing row is touched.

-- CreateEnum
CREATE TYPE "KgLossReason" AS ENUM ('MOISTURE_LOSS', 'DRYING', 'TRANSPORTATION_LOSS', 'HANDLING_LOSS', 'OTHER');

-- AlterEnum
ALTER TYPE "JournalSourceType" ADD VALUE IF NOT EXISTS 'KG_LOSS';

-- CreateTable
CREATE TABLE "kg_losses" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "lossNumber" TEXT NOT NULL,
    "shipmentId" TEXT NOT NULL,
    "purchaseContractId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "containerId" TEXT,
    "lossDate" DATE NOT NULL,
    "quantityKg" DECIMAL(18,3) NOT NULL,
    "costPerKgLocal" DECIMAL(18,8) NOT NULL,
    "amountLocal" DECIMAL(18,4) NOT NULL,
    "costPerKgUsd" DECIMAL(18,8) NOT NULL,
    "amountUsd" DECIMAL(18,4) NOT NULL,
    "reason" "KgLossReason" NOT NULL,
    "remarks" TEXT,
    "status" "TransactionStatus" NOT NULL DEFAULT 'POSTED',
    "reversedAt" TIMESTAMP(3),
    "reversalReason" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kg_losses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "kg_losses_companyId_lossDate_idx" ON "kg_losses"("companyId", "lossDate");

-- CreateIndex
CREATE INDEX "kg_losses_shipmentId_idx" ON "kg_losses"("shipmentId");

-- CreateIndex
CREATE INDEX "kg_losses_purchaseContractId_idx" ON "kg_losses"("purchaseContractId");

-- CreateIndex
CREATE INDEX "kg_losses_batchId_idx" ON "kg_losses"("batchId");

-- CreateIndex
CREATE UNIQUE INDEX "kg_losses_companyId_lossNumber_key" ON "kg_losses"("companyId", "lossNumber");

-- AddForeignKey
ALTER TABLE "kg_losses" ADD CONSTRAINT "kg_losses_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kg_losses" ADD CONSTRAINT "kg_losses_shipmentId_fkey" FOREIGN KEY ("shipmentId") REFERENCES "shipments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kg_losses" ADD CONSTRAINT "kg_losses_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kg_losses" ADD CONSTRAINT "kg_losses_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kg_losses" ADD CONSTRAINT "kg_losses_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
