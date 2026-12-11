ALTER TABLE "quotation_settings" ADD COLUMN IF NOT EXISTS "validity_default" TEXT NOT NULL DEFAULT '07 Days';
ALTER TABLE "quotation_settings" ADD COLUMN IF NOT EXISTS "delivery_default" TEXT NOT NULL DEFAULT '01 Week (Ex. Works)';
ALTER TABLE "quotation_settings" ADD COLUMN IF NOT EXISTS "advance_default" TEXT NOT NULL DEFAULT '80% Advance & 20% Before Delivery';
ALTER TABLE "quotation_settings" ADD COLUMN IF NOT EXISTS "exclusions_default" TEXT NOT NULL DEFAULT 'All Civil, Electrical & Plumbing works';
