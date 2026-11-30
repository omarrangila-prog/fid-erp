-- A supplier payment's dollars are settled at the purchase order's USD/local
-- rate in force when the payment was posted. Recorded on the allocation so a
-- later correction of the order's rate moves only the part not yet paid.
-- Nullable and additive: existing rows keep their figures; a payment posted
-- before this column existed is locked at the order's rate the next time the
-- order is corrected.
ALTER TABLE "payment_allocations" ADD COLUMN "lockedRateLocalPerUsd" DECIMAL(18,8);
