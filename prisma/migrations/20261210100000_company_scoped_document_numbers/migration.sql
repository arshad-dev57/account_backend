-- Document numbers must be unique per company (tenant), not globally.
-- Each ERP customer can start series from 001 independently.

-- orders
DROP INDEX IF EXISTS "orders_order_number_key";
DO $$ BEGIN ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "orders_order_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "orders_company_id_order_number_key" ON "orders"("company_id", "order_number");

-- warehouse_purchases
DROP INDEX IF EXISTS "warehouse_purchases_purchase_number_key";
DO $$ BEGIN ALTER TABLE "warehouse_purchases" DROP CONSTRAINT IF EXISTS "warehouse_purchases_purchase_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "warehouse_purchases_company_id_purchase_number_key" ON "warehouse_purchases"("company_id", "purchase_number");

-- warehouse_invoices
DROP INDEX IF EXISTS "warehouse_invoices_invoice_number_key";
DO $$ BEGIN ALTER TABLE "warehouse_invoices" DROP CONSTRAINT IF EXISTS "warehouse_invoices_invoice_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "warehouse_invoices_company_id_invoice_number_key" ON "warehouse_invoices"("company_id", "invoice_number");

-- deliveries
DROP INDEX IF EXISTS "deliveries_delivery_number_key";
DO $$ BEGIN ALTER TABLE "deliveries" DROP CONSTRAINT IF EXISTS "deliveries_delivery_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "deliveries_company_id_delivery_number_key" ON "deliveries"("company_id", "delivery_number");

-- quotations
DROP INDEX IF EXISTS "quotations_quotation_number_key";
DO $$ BEGIN ALTER TABLE "quotations" DROP CONSTRAINT IF EXISTS "quotations_quotation_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "quotations_company_id_quotation_number_key" ON "quotations"("company_id", "quotation_number");

-- purchase_orders
DROP INDEX IF EXISTS "purchase_orders_order_number_key";
DO $$ BEGIN ALTER TABLE "purchase_orders" DROP CONSTRAINT IF EXISTS "purchase_orders_order_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "purchase_orders_company_id_order_number_key" ON "purchase_orders"("company_id", "order_number");

-- purchase_requisitions
DROP INDEX IF EXISTS "purchase_requisitions_requisition_number_key";
DO $$ BEGIN ALTER TABLE "purchase_requisitions" DROP CONSTRAINT IF EXISTS "purchase_requisitions_requisition_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "purchase_requisitions_company_id_requisition_number_key" ON "purchase_requisitions"("company_id", "requisition_number");

-- goods_receivings
DROP INDEX IF EXISTS "goods_receivings_grn_number_key";
DO $$ BEGIN ALTER TABLE "goods_receivings" DROP CONSTRAINT IF EXISTS "goods_receivings_grn_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "goods_receivings_company_id_grn_number_key" ON "goods_receivings"("company_id", "grn_number");

-- purchase_invoices
DROP INDEX IF EXISTS "purchase_invoices_invoice_number_key";
DO $$ BEGIN ALTER TABLE "purchase_invoices" DROP CONSTRAINT IF EXISTS "purchase_invoices_invoice_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "purchase_invoices_company_id_invoice_number_key" ON "purchase_invoices"("company_id", "invoice_number");

-- sales_invoices
DROP INDEX IF EXISTS "sales_invoices_invoice_number_key";
DO $$ BEGIN ALTER TABLE "sales_invoices" DROP CONSTRAINT IF EXISTS "sales_invoices_invoice_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "sales_invoices_company_id_invoice_number_key" ON "sales_invoices"("company_id", "invoice_number");

-- manufacturing_production_orders
DROP INDEX IF EXISTS "manufacturing_production_orders_order_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_production_orders" DROP CONSTRAINT IF EXISTS "manufacturing_production_orders_order_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_production_orders_company_id_order_number_key" ON "manufacturing_production_orders"("company_id", "order_number");

-- manufacturing_maintenance_orders
DROP INDEX IF EXISTS "manufacturing_maintenance_orders_order_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_maintenance_orders" DROP CONSTRAINT IF EXISTS "manufacturing_maintenance_orders_order_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_maintenance_orders_company_id_order_number_key" ON "manufacturing_maintenance_orders"("company_id", "order_number");

-- manufacturing_subcontract_orders
DROP INDEX IF EXISTS "manufacturing_subcontract_orders_order_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_subcontract_orders" DROP CONSTRAINT IF EXISTS "manufacturing_subcontract_orders_order_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_subcontract_orders_company_id_order_number_key" ON "manufacturing_subcontract_orders"("company_id", "order_number");
