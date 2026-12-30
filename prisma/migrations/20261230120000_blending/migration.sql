-- Blend Calculation (client, 30 Dec): roasted coffees mixed into a blend batch of its own. Additive only.
-- CreateEnum
CREATE TYPE "BlendGrind" AS ENUM ('POWDER', 'BEANS');

-- AlterEnum
ALTER TYPE "JournalSourceType" ADD VALUE IF NOT EXISTS 'BLENDING';

-- AlterEnum
ALTER TYPE "CoffeeForm" ADD VALUE IF NOT EXISTS 'BLEND';

-- AlterTable
ALTER TABLE "expenses" ADD COLUMN     "blendBatchId" TEXT;

-- CreateTable
CREATE TABLE "blend_batches" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "blendNumber" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "grind" "BlendGrind" NOT NULL DEFAULT 'POWDER',
    "blendDate" DATE NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "inputKg" DECIMAL(18,3) NOT NULL,
    "lossKg" DECIMAL(18,3) NOT NULL DEFAULT 0,
    "outputKg" DECIMAL(18,3) NOT NULL,
    "coffeeCostLocal" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "coffeeCostUsd" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "chargesLocal" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "chargesUsd" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "costLocal" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "costUsd" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "ratePerKg" DECIMAL(18,4),
    "blendItemId" TEXT,
    "blendBatchId" TEXT,
    "notes" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "blend_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "blend_components" (
    "id" TEXT NOT NULL,
    "blendId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "batchId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "sharePct" DECIMAL(7,4) NOT NULL,
    "quantityKg" DECIMAL(18,3) NOT NULL,
    "costPerKgLocal" DECIMAL(18,8) NOT NULL,
    "costPerKgUsd" DECIMAL(18,8) NOT NULL,
    "costLocal" DECIMAL(18,4) NOT NULL,
    "costUsd" DECIMAL(18,4) NOT NULL,

    CONSTRAINT "blend_components_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "blend_batches_blendBatchId_key" ON "blend_batches"("blendBatchId");

-- CreateIndex
CREATE INDEX "blend_batches_companyId_blendDate_idx" ON "blend_batches"("companyId", "blendDate");

-- CreateIndex
CREATE UNIQUE INDEX "blend_batches_companyId_blendNumber_key" ON "blend_batches"("companyId", "blendNumber");

-- CreateIndex
CREATE INDEX "blend_components_blendId_idx" ON "blend_components"("blendId");

-- CreateIndex
CREATE INDEX "blend_components_batchId_idx" ON "blend_components"("batchId");

-- AddForeignKey
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_blendBatchId_fkey" FOREIGN KEY ("blendBatchId") REFERENCES "blend_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blend_batches" ADD CONSTRAINT "blend_batches_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blend_batches" ADD CONSTRAINT "blend_batches_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blend_batches" ADD CONSTRAINT "blend_batches_blendItemId_fkey" FOREIGN KEY ("blendItemId") REFERENCES "coffee_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blend_batches" ADD CONSTRAINT "blend_batches_blendBatchId_fkey" FOREIGN KEY ("blendBatchId") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blend_batches" ADD CONSTRAINT "blend_batches_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blend_components" ADD CONSTRAINT "blend_components_blendId_fkey" FOREIGN KEY ("blendId") REFERENCES "blend_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blend_components" ADD CONSTRAINT "blend_components_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blend_components" ADD CONSTRAINT "blend_components_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "coffee_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blend_components" ADD CONSTRAINT "blend_components_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

