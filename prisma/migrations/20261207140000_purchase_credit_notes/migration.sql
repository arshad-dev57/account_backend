-- Purchase credit notes (supplier credit / AP reduction) + applications

CREATE TABLE IF NOT EXISTS "purchase_credit_notes" (
    "id" TEXT NOT NULL,
    "credit_number" TEXT NOT NULL,
    "credit_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supplier_id" TEXT NOT NULL,
    "supplier_name" TEXT NOT NULL,
    "purchase_invoice_id" TEXT,
    "purchase_invoice_number" TEXT,
    "reason_type" TEXT NOT NULL,
    "reason" TEXT NOT NULL DEFAULT '',
    "amount" DOUBLE PRECISION NOT NULL,
    "applied_amount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "remaining_amount" DOUBLE PRECISION NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Issued',
    "notes" TEXT,
    "journal_entry_id" TEXT,
    "created_by" TEXT NOT NULL,
    "updated_by" TEXT,
    "cancelled_by" TEXT,
    "cancelled_at" TIMESTAMP(3),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,
    "fiscal_year_id" TEXT,
    "company_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "purchase_credit_notes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "purchase_credit_notes_journal_entry_id_key"
  ON "purchase_credit_notes"("journal_entry_id");

CREATE UNIQUE INDEX IF NOT EXISTS "purchase_credit_notes_company_id_credit_number_key"
  ON "purchase_credit_notes"("company_id", "credit_number");

CREATE INDEX IF NOT EXISTS "purchase_credit_notes_supplier_id_idx" ON "purchase_credit_notes"("supplier_id");
CREATE INDEX IF NOT EXISTS "purchase_credit_notes_purchase_invoice_id_idx" ON "purchase_credit_notes"("purchase_invoice_id");
CREATE INDEX IF NOT EXISTS "purchase_credit_notes_status_idx" ON "purchase_credit_notes"("status");
CREATE INDEX IF NOT EXISTS "purchase_credit_notes_credit_date_idx" ON "purchase_credit_notes"("credit_date");
CREATE INDEX IF NOT EXISTS "purchase_credit_notes_company_id_idx" ON "purchase_credit_notes"("company_id");
CREATE INDEX IF NOT EXISTS "purchase_credit_notes_fiscal_year_id_idx" ON "purchase_credit_notes"("fiscal_year_id");

DO $$ BEGIN
  ALTER TABLE "purchase_credit_notes"
    ADD CONSTRAINT "purchase_credit_notes_supplier_id_fkey"
    FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "purchase_credit_notes"
    ADD CONSTRAINT "purchase_credit_notes_purchase_invoice_id_fkey"
    FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "purchase_credit_notes"
    ADD CONSTRAINT "purchase_credit_notes_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "purchase_credit_notes"
    ADD CONSTRAINT "purchase_credit_notes_fiscal_year_id_fkey"
    FOREIGN KEY ("fiscal_year_id") REFERENCES "fiscal_years"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "purchase_credit_note_applications" (
    "id" TEXT NOT NULL,
    "credit_note_id" TEXT NOT NULL,
    "purchase_invoice_id" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "applied_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "applied_by" TEXT NOT NULL,
    CONSTRAINT "purchase_credit_note_applications_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "purchase_credit_note_applications_credit_note_id_idx"
  ON "purchase_credit_note_applications"("credit_note_id");
CREATE INDEX IF NOT EXISTS "purchase_credit_note_applications_purchase_invoice_id_idx"
  ON "purchase_credit_note_applications"("purchase_invoice_id");

DO $$ BEGIN
  ALTER TABLE "purchase_credit_note_applications"
    ADD CONSTRAINT "purchase_credit_note_applications_credit_note_id_fkey"
    FOREIGN KEY ("credit_note_id") REFERENCES "purchase_credit_notes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "purchase_credit_note_applications"
    ADD CONSTRAINT "purchase_credit_note_applications_purchase_invoice_id_fkey"
    FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
