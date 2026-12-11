-- Purchase invoice: manual invoices + professional header details / extra charges

ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "invoice_type" TEXT NOT NULL DEFAULT 'Source';
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "supplier_address" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "supplier_tax_number" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "supplier_invoice_date" TIMESTAMP(3);
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "reference_no" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "billing_address" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "delivery_address" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "shipping_method" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "delivery_terms" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "shipping_charges" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "other_charges" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "round_off" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "terms_conditions" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN IF NOT EXISTS "internal_notes" TEXT;
