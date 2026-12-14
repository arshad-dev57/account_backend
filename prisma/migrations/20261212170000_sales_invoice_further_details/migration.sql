-- Sales invoice: manual-style header details + freight / other / round-off (parity with purchase invoices)
ALTER TABLE "sales_invoices" ADD COLUMN IF NOT EXISTS "invoice_type" TEXT NOT NULL DEFAULT 'Standard';
ALTER TABLE "sales_invoices" ADD COLUMN IF NOT EXISTS "reference_no" TEXT;
ALTER TABLE "sales_invoices" ADD COLUMN IF NOT EXISTS "shipping_method" TEXT;
ALTER TABLE "sales_invoices" ADD COLUMN IF NOT EXISTS "delivery_terms" TEXT;
ALTER TABLE "sales_invoices" ADD COLUMN IF NOT EXISTS "shipping_charges" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "sales_invoices" ADD COLUMN IF NOT EXISTS "other_charges" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "sales_invoices" ADD COLUMN IF NOT EXISTS "round_off" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "sales_invoices" ADD COLUMN IF NOT EXISTS "internal_notes" TEXT;
