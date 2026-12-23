-- Production costing snapshots, job-card actual cost, and manual/linked production costs.

ALTER TABLE "manufacturing_production_orders"
  ADD COLUMN IF NOT EXISTS "planned_cost" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_production_orders"
  ADD COLUMN IF NOT EXISTS "actual_cost" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_production_orders"
  ADD COLUMN IF NOT EXISTS "unit_cost" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_production_orders"
  ADD COLUMN IF NOT EXISTS "fg_capitalized_value" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_production_orders"
  ADD COLUMN IF NOT EXISTS "costing_snapshot" JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE "manufacturing_work_orders"
  ADD COLUMN IF NOT EXISTS "labour_cost" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_work_orders"
  ADD COLUMN IF NOT EXISTS "machine_cost" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_work_orders"
  ADD COLUMN IF NOT EXISTS "costing_snapshot" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE "manufacturing_work_orders"
  ADD COLUMN IF NOT EXISTS "cost_correction_reason" TEXT;
ALTER TABLE "manufacturing_work_orders"
  ADD COLUMN IF NOT EXISTS "cost_correction_history" JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS "manufacturing_production_costs" (
  "id" TEXT NOT NULL,
  "company_id" TEXT NOT NULL,
  "production_order_id" TEXT,
  "category" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "amount" DOUBLE PRECISION NOT NULL,
  "posting_date" TIMESTAMP(3) NOT NULL,
  "vendor_id" TEXT,
  "vendor_name" TEXT NOT NULL DEFAULT '',
  "reference_number" TEXT NOT NULL DEFAULT '',
  "attachment_url" TEXT NOT NULL DEFAULT '',
  "treatment" TEXT NOT NULL DEFAULT 'direct',
  "allocation_basis" TEXT NOT NULL DEFAULT 'quantity',
  "status" TEXT NOT NULL DEFAULT 'Draft',
  "source_type" TEXT NOT NULL DEFAULT 'manual',
  "source_id" TEXT,
  "linked_expense_id" TEXT,
  "linked_purchase_invoice_id" TEXT,
  "journal_entry_id" TEXT,
  "reversal_journal_entry_id" TEXT,
  "audit_log" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "created_by" TEXT NOT NULL,
  "posted_by" TEXT,
  "posted_at" TIMESTAMP(3),
  "reversed_by" TEXT,
  "reversed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "manufacturing_production_costs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "manufacturing_production_cost_allocations" (
  "id" TEXT NOT NULL,
  "company_id" TEXT NOT NULL,
  "cost_id" TEXT NOT NULL,
  "production_order_id" TEXT NOT NULL,
  "basis_value" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "percent" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "amount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "manufacturing_production_cost_allocations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "manufacturing_cost_postings" (
  "id" TEXT NOT NULL,
  "company_id" TEXT NOT NULL,
  "production_order_id" TEXT NOT NULL,
  "source_type" TEXT NOT NULL,
  "source_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "posting_key" TEXT NOT NULL,
  "journal_entry_id" TEXT,
  "status" TEXT NOT NULL DEFAULT 'Posted',
  "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "manufacturing_cost_postings_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "manufacturing_production_costs_company_id_production_order_id_idx"
  ON "manufacturing_production_costs"("company_id", "production_order_id");
CREATE INDEX IF NOT EXISTS "manufacturing_production_costs_company_id_status_idx"
  ON "manufacturing_production_costs"("company_id", "status");
CREATE INDEX IF NOT EXISTS "manufacturing_production_costs_linked_expense_id_idx"
  ON "manufacturing_production_costs"("linked_expense_id");
CREATE INDEX IF NOT EXISTS "manufacturing_production_costs_linked_purchase_invoice_id_idx"
  ON "manufacturing_production_costs"("linked_purchase_invoice_id");
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_production_cost_allocations_cost_id_production_order_id_key"
  ON "manufacturing_production_cost_allocations"("cost_id", "production_order_id");
CREATE INDEX IF NOT EXISTS "manufacturing_production_cost_allocations_company_id_production_order_id_idx"
  ON "manufacturing_production_cost_allocations"("company_id", "production_order_id");
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_cost_postings_company_id_posting_key_key"
  ON "manufacturing_cost_postings"("company_id", "posting_key");
CREATE INDEX IF NOT EXISTS "manufacturing_cost_postings_company_id_production_order_id_status_idx"
  ON "manufacturing_cost_postings"("company_id", "production_order_id", "status");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'manufacturing_production_cost_allocations_cost_id_fkey'
  ) THEN
    ALTER TABLE "manufacturing_production_cost_allocations"
      ADD CONSTRAINT "manufacturing_production_cost_allocations_cost_id_fkey"
      FOREIGN KEY ("cost_id") REFERENCES "manufacturing_production_costs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
