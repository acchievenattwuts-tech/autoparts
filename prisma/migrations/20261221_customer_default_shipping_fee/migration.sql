-- Default shipping fee per customer (2026-12-21), approved by the owner.
-- Additive only (nullable, no default, no rewrite) and must be applied BEFORE deploying the code.
-- Apply with: npx prisma db execute --file prisma/migrations/20261221_customer_default_shipping_fee/migration.sql

BEGIN;
-- Give up instead of queueing behind a long transaction and blocking customer reads.
SET LOCAL lock_timeout = '5s';
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "defaultShippingFee" DECIMAL(10, 2);
COMMIT;
