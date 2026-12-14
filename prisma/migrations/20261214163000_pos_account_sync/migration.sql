-- Operational POS account rows so every mobile can push and pull the same ledger.
CREATE TABLE IF NOT EXISTS "pos_account_syncs" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "voucher" TEXT NOT NULL DEFAULT '',
    "particular" TEXT NOT NULL DEFAULT '',
    "account" TEXT NOT NULL DEFAULT '',
    "method" TEXT NOT NULL DEFAULT 'Cash',
    "category" TEXT NOT NULL DEFAULT '',
    "party" TEXT NOT NULL DEFAULT '',
    "debit" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "credit" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "amount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "payload" JSONB,
    "journal_entry_id" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pos_account_syncs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "pos_account_syncs_company_id_client_id_key"
  ON "pos_account_syncs"("company_id", "client_id");

CREATE INDEX IF NOT EXISTS "pos_account_syncs_company_id_idx"
  ON "pos_account_syncs"("company_id");

CREATE INDEX IF NOT EXISTS "pos_account_syncs_date_idx"
  ON "pos_account_syncs"("date");
