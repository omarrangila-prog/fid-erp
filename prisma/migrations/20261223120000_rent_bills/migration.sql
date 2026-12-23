-- Monthly rent bills (client, 23 Dec). Additive only: two nullable columns
-- and an index. No existing row changes.

-- AlterTable
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "billDate" DATE;

-- AlterTable
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "matchedJournalEntryId" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "payments_matchedJournalEntryId_idx" ON "payments"("matchedJournalEntryId");
