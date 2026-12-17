-- Sampling Expense (client, 17 Dec): coffee given to a customer as a sample.
-- Additive only: a new enum value and a new table. No existing row changes.

-- AlterEnum
ALTER TYPE "JournalSourceType" ADD VALUE IF NOT EXISTS 'SAMPLE';

-- CreateTable
CREATE TABLE "sample_issues" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "sampleNumber" TEXT NOT NULL,
    "status" "TransactionStatus" NOT NULL DEFAULT 'POSTED',
    "sampleDate" DATE NOT NULL,
    "customerId" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "purchaseContractId" TEXT,
    "quantityKg" DECIMAL(18,3) NOT NULL,
    "costPerKgLocal" DECIMAL(18,8) NOT NULL,
    "costPerKgUsd" DECIMAL(18,8) NOT NULL,
    "costLocal" DECIMAL(18,4) NOT NULL,
    "costUsd" DECIMAL(18,4) NOT NULL,
    "receivedAmount" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "receivedUsd" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "cashBankAccountId" TEXT,
    "notes" TEXT,
    "reversedAt" TIMESTAMP(3),
    "reversalReason" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sample_issues_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sample_issues_companyId_sampleNumber_key" ON "sample_issues"("companyId", "sampleNumber");
CREATE INDEX "sample_issues_companyId_status_idx" ON "sample_issues"("companyId", "status");
CREATE INDEX "sample_issues_batchId_idx" ON "sample_issues"("batchId");
CREATE INDEX "sample_issues_customerId_idx" ON "sample_issues"("customerId");

-- AddForeignKey
ALTER TABLE "sample_issues" ADD CONSTRAINT "sample_issues_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sample_issues" ADD CONSTRAINT "sample_issues_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "sample_issues" ADD CONSTRAINT "sample_issues_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "sample_issues" ADD CONSTRAINT "sample_issues_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "sample_issues" ADD CONSTRAINT "sample_issues_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "coffee_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "sample_issues" ADD CONSTRAINT "sample_issues_cashBankAccountId_fkey" FOREIGN KEY ("cashBankAccountId") REFERENCES "cash_bank_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "sample_issues" ADD CONSTRAINT "sample_issues_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
