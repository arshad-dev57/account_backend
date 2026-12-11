-- Quotation letter document fields
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "reference_no" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "attention_of" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "subject" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "opening_text" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "validity_text" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "delivery_terms" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "advance_terms" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "exclusions" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "warranty" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "gst_note" TEXT NOT NULL DEFAULT '';

-- Quotation item letter columns
ALTER TABLE "quotation_items" ADD COLUMN IF NOT EXISTS "item_tag" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotation_items" ADD COLUMN IF NOT EXISTS "description" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotation_items" ADD COLUMN IF NOT EXISTS "unit" TEXT NOT NULL DEFAULT 'Pcs';

-- Quotation settings (letterhead / bank / closing)
CREATE TABLE IF NOT EXISTS "quotation_settings" (
    "id" TEXT NOT NULL,
    "scope_key" TEXT NOT NULL,
    "company_id" TEXT,
    "user_id" TEXT NOT NULL,
    "company_name" TEXT NOT NULL DEFAULT '',
    "company_address" TEXT NOT NULL DEFAULT '',
    "phone_primary" TEXT NOT NULL DEFAULT '',
    "phone_secondary" TEXT NOT NULL DEFAULT '',
    "email_primary" TEXT NOT NULL DEFAULT '',
    "email_secondary" TEXT NOT NULL DEFAULT '',
    "website" TEXT NOT NULL DEFAULT '',
    "logo" TEXT NOT NULL DEFAULT '',
    "bank_name" TEXT NOT NULL DEFAULT '',
    "account_title" TEXT NOT NULL DEFAULT '',
    "account_number" TEXT NOT NULL DEFAULT '',
    "gst_number" TEXT NOT NULL DEFAULT '',
    "ntn_number" TEXT NOT NULL DEFAULT '',
    "gst_note" TEXT NOT NULL DEFAULT 'GST will be added on Actual Amount',
    "opening_text_default" TEXT NOT NULL DEFAULT 'Good Day, Refer to your e-mail We are pleased to offer our best competitive prices of the following.',
    "warranty_default" TEXT NOT NULL DEFAULT '',
    "closing_for" TEXT NOT NULL DEFAULT '',
    "signatory_name" TEXT NOT NULL DEFAULT '',
    "signatory_title" TEXT NOT NULL DEFAULT '',
    "signatory_cell" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "quotation_settings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "quotation_settings_scope_key_key" ON "quotation_settings"("scope_key");
CREATE INDEX IF NOT EXISTS "quotation_settings_company_id_idx" ON "quotation_settings"("company_id");
CREATE INDEX IF NOT EXISTS "quotation_settings_user_id_idx" ON "quotation_settings"("user_id");

DO $$ BEGIN
  ALTER TABLE "quotation_settings" ADD CONSTRAINT "quotation_settings_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "quotation_settings" ADD CONSTRAINT "quotation_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
