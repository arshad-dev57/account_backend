-- Optical POS mode plus per-customer glasses / contact-lens prescription profile.

ALTER TABLE "customers"
  ADD COLUMN IF NOT EXISTS "optical_profile" JSONB;
