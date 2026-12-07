-- Settings → Invoice Numbers (document series).
-- Local DBs already had these via `prisma db push`; Railway never got a migration.

CREATE TABLE IF NOT EXISTS "company_document_numbering_settings" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "allow_manual_invoice_number" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "company_document_numbering_settings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "company_document_numbering_settings_company_id_key"
  ON "company_document_numbering_settings"("company_id");

DO $$ BEGIN
  ALTER TABLE "company_document_numbering_settings"
    ADD CONSTRAINT "company_document_numbering_settings_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "document_number_series" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "setting_id" TEXT NOT NULL,
    "document_type" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "next_number" INTEGER NOT NULL DEFAULT 1,
    "pad_length" INTEGER NOT NULL DEFAULT 4,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "document_number_series_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "document_number_series_company_id_document_type_key"
  ON "document_number_series"("company_id", "document_type");

CREATE INDEX IF NOT EXISTS "document_number_series_company_id_idx"
  ON "document_number_series"("company_id");

CREATE INDEX IF NOT EXISTS "document_number_series_setting_id_idx"
  ON "document_number_series"("setting_id");

DO $$ BEGIN
  ALTER TABLE "document_number_series"
    ADD CONSTRAINT "document_number_series_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "document_number_series"
    ADD CONSTRAINT "document_number_series_setting_id_fkey"
    FOREIGN KEY ("setting_id") REFERENCES "company_document_numbering_settings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
