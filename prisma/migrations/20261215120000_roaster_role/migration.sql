-- Roasters get a role of their own, so a roasting company is chosen apart
-- from the green coffee suppliers; and a roasting batch records the price per
-- KG its bill was worked out from. Additive only: nothing existing changes.
ALTER TABLE "vendors" ADD COLUMN "isRoaster" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "roasting_batches" ADD COLUMN "roastRatePerKg" DECIMAL(18,4);
ALTER TABLE "roasting_batches" ADD COLUMN "roastRateCurrency" VARCHAR(3);

-- Whoever has already roasted a batch is a roaster.
UPDATE "vendors" SET "isRoaster" = true
 WHERE "id" IN (SELECT "vendorId" FROM "roasting_batches" WHERE "vendorId" IS NOT NULL);
