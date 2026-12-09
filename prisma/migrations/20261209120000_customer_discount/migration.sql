-- A receipt that is a discount allowed to the customer, not money. Additive only.
ALTER TYPE "PaymentMethod" ADD VALUE IF NOT EXISTS 'DISCOUNT';
