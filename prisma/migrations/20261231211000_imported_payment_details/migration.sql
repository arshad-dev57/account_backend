ALTER TABLE "legacy_ledger_entries" ADD COLUMN IF NOT EXISTS "payment_details" JSONB;
