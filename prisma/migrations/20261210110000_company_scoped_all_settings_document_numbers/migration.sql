-- Scope remaining Settings → Invoice Numbers document fields to companyId.
-- Each ERP company can start every series from 0001 independently.

DROP INDEX IF EXISTS "returns_return_number_key";
DO $$ BEGIN ALTER TABLE "returns" DROP CONSTRAINT IF EXISTS "returns_return_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "returns_company_id_return_number_key" ON "returns"("company_id", "return_number");

DROP INDEX IF EXISTS "refunds_refund_number_key";
DO $$ BEGIN ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "refunds_refund_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "refunds_company_id_refund_number_key" ON "refunds"("company_id", "refund_number");

DROP INDEX IF EXISTS "sales_payments_received_payment_number_key";
DO $$ BEGIN ALTER TABLE "sales_payments_received" DROP CONSTRAINT IF EXISTS "sales_payments_received_payment_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "sales_payments_received_company_id_payment_number_key" ON "sales_payments_received"("company_id", "payment_number");

DROP INDEX IF EXISTS "payments_received_payment_number_key";
DO $$ BEGIN ALTER TABLE "payments_received" DROP CONSTRAINT IF EXISTS "payments_received_payment_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "payments_received_company_id_payment_number_key" ON "payments_received"("company_id", "payment_number");

DROP INDEX IF EXISTS "purchase_payments_make_payment_number_key";
DO $$ BEGIN ALTER TABLE "purchase_payments_make" DROP CONSTRAINT IF EXISTS "purchase_payments_make_payment_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "purchase_payments_make_company_id_payment_number_key" ON "purchase_payments_make"("company_id", "payment_number");

DROP INDEX IF EXISTS "purchase_returns_return_number_key";
DO $$ BEGIN ALTER TABLE "purchase_returns" DROP CONSTRAINT IF EXISTS "purchase_returns_return_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "purchase_returns_company_id_return_number_key" ON "purchase_returns"("company_id", "return_number");

DROP INDEX IF EXISTS "payments_made_payment_number_key";
DO $$ BEGIN ALTER TABLE "payments_made" DROP CONSTRAINT IF EXISTS "payments_made_payment_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "payments_made_company_id_payment_number_key" ON "payments_made"("company_id", "payment_number");

DROP INDEX IF EXISTS "manufacturing_boms_bom_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_boms" DROP CONSTRAINT IF EXISTS "manufacturing_boms_bom_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_boms_company_id_bom_number_key" ON "manufacturing_boms"("company_id", "bom_number");

DROP INDEX IF EXISTS "manufacturing_routings_routing_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_routings" DROP CONSTRAINT IF EXISTS "manufacturing_routings_routing_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_routings_company_id_routing_number_key" ON "manufacturing_routings"("company_id", "routing_number");

DROP INDEX IF EXISTS "manufacturing_work_centers_work_center_code_key";
DO $$ BEGIN ALTER TABLE "manufacturing_work_centers" DROP CONSTRAINT IF EXISTS "manufacturing_work_centers_work_center_code_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_work_centers_company_id_work_center_code_key" ON "manufacturing_work_centers"("company_id", "work_center_code");

DROP INDEX IF EXISTS "manufacturing_machines_machine_code_key";
DO $$ BEGIN ALTER TABLE "manufacturing_machines" DROP CONSTRAINT IF EXISTS "manufacturing_machines_machine_code_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_machines_company_id_machine_code_key" ON "manufacturing_machines"("company_id", "machine_code");

DROP INDEX IF EXISTS "manufacturing_work_orders_work_order_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_work_orders" DROP CONSTRAINT IF EXISTS "manufacturing_work_orders_work_order_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_work_orders_company_id_work_order_number_key" ON "manufacturing_work_orders"("company_id", "work_order_number");

DROP INDEX IF EXISTS "manufacturing_material_reservations_reservation_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_material_reservations" DROP CONSTRAINT IF EXISTS "manufacturing_material_reservations_reservation_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_material_reservations_company_id_reservation_number_key" ON "manufacturing_material_reservations"("company_id", "reservation_number");

DROP INDEX IF EXISTS "manufacturing_material_issues_issue_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_material_issues" DROP CONSTRAINT IF EXISTS "manufacturing_material_issues_issue_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_material_issues_company_id_issue_number_key" ON "manufacturing_material_issues"("company_id", "issue_number");

DROP INDEX IF EXISTS "manufacturing_scraps_scrap_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_scraps" DROP CONSTRAINT IF EXISTS "manufacturing_scraps_scrap_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_scraps_company_id_scrap_number_key" ON "manufacturing_scraps"("company_id", "scrap_number");

DROP INDEX IF EXISTS "manufacturing_reworks_rework_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_reworks" DROP CONSTRAINT IF EXISTS "manufacturing_reworks_rework_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_reworks_company_id_rework_number_key" ON "manufacturing_reworks"("company_id", "rework_number");

DROP INDEX IF EXISTS "manufacturing_quality_inspections_inspection_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_quality_inspections" DROP CONSTRAINT IF EXISTS "manufacturing_quality_inspections_inspection_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_quality_inspections_company_id_inspection_number_key" ON "manufacturing_quality_inspections"("company_id", "inspection_number");

DROP INDEX IF EXISTS "manufacturing_maintenance_requests_request_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_maintenance_requests" DROP CONSTRAINT IF EXISTS "manufacturing_maintenance_requests_request_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_maintenance_requests_company_id_request_number_key" ON "manufacturing_maintenance_requests"("company_id", "request_number");

DROP INDEX IF EXISTS "manufacturing_subcontract_vendors_vendor_code_key";
DO $$ BEGIN ALTER TABLE "manufacturing_subcontract_vendors" DROP CONSTRAINT IF EXISTS "manufacturing_subcontract_vendors_vendor_code_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_subcontract_vendors_company_id_vendor_code_key" ON "manufacturing_subcontract_vendors"("company_id", "vendor_code");

DROP INDEX IF EXISTS "manufacturing_mrps_mrp_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_mrps" DROP CONSTRAINT IF EXISTS "manufacturing_mrps_mrp_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_mrps_company_id_mrp_number_key" ON "manufacturing_mrps"("company_id", "mrp_number");

DROP INDEX IF EXISTS "manufacturing_mps_mps_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_mps" DROP CONSTRAINT IF EXISTS "manufacturing_mps_mps_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_mps_company_id_mps_number_key" ON "manufacturing_mps"("company_id", "mps_number");

DROP INDEX IF EXISTS "manufacturing_demands_demand_number_key";
DO $$ BEGIN ALTER TABLE "manufacturing_demands" DROP CONSTRAINT IF EXISTS "manufacturing_demands_demand_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_demands_company_id_demand_number_key" ON "manufacturing_demands"("company_id", "demand_number");

DROP INDEX IF EXISTS "internal_transfers_transfer_number_key";
DO $$ BEGIN ALTER TABLE "internal_transfers" DROP CONSTRAINT IF EXISTS "internal_transfers_transfer_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "internal_transfers_company_id_transfer_number_key" ON "internal_transfers"("company_id", "transfer_number");

DROP INDEX IF EXISTS "stock_write_offs_write_off_number_key";
DO $$ BEGIN ALTER TABLE "stock_write_offs" DROP CONSTRAINT IF EXISTS "stock_write_offs_write_off_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "stock_write_offs_company_id_write_off_number_key" ON "stock_write_offs"("company_id", "write_off_number");

DROP INDEX IF EXISTS "journal_entries_entry_number_key";
DO $$ BEGIN ALTER TABLE "journal_entries" DROP CONSTRAINT IF EXISTS "journal_entries_entry_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "journal_entries_company_id_entry_number_key" ON "journal_entries"("company_id", "entry_number");

DROP INDEX IF EXISTS "incomes_income_number_key";
DO $$ BEGIN ALTER TABLE "incomes" DROP CONSTRAINT IF EXISTS "incomes_income_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "incomes_company_id_income_number_key" ON "incomes"("company_id", "income_number");

DROP INDEX IF EXISTS "expenses_expense_number_key";
DO $$ BEGIN ALTER TABLE "expenses" DROP CONSTRAINT IF EXISTS "expenses_expense_number_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "expenses_company_id_expense_number_key" ON "expenses"("company_id", "expense_number");

-- Manufacturing docs that store series value in name
DROP INDEX IF EXISTS "manufacturing_production_plans_name_key";
DO $$ BEGIN ALTER TABLE "manufacturing_production_plans" DROP CONSTRAINT IF EXISTS "manufacturing_production_plans_name_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_production_plans_company_id_name_key" ON "manufacturing_production_plans"("company_id", "name");

DROP INDEX IF EXISTS "manufacturing_downtime_entries_name_key";
DO $$ BEGIN ALTER TABLE "manufacturing_downtime_entries" DROP CONSTRAINT IF EXISTS "manufacturing_downtime_entries_name_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_downtime_entries_company_id_name_key" ON "manufacturing_downtime_entries"("company_id", "name");

DROP INDEX IF EXISTS "manufacturing_stock_entries_name_key";
DO $$ BEGIN ALTER TABLE "manufacturing_stock_entries" DROP CONSTRAINT IF EXISTS "manufacturing_stock_entries_name_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_stock_entries_company_id_name_key" ON "manufacturing_stock_entries"("company_id", "name");

DROP INDEX IF EXISTS "manufacturing_bom_creators_name_key";
DO $$ BEGIN ALTER TABLE "manufacturing_bom_creators" DROP CONSTRAINT IF EXISTS "manufacturing_bom_creators_name_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_bom_creators_company_id_name_key" ON "manufacturing_bom_creators"("company_id", "name");

DROP INDEX IF EXISTS "manufacturing_bom_update_tools_name_key";
DO $$ BEGIN ALTER TABLE "manufacturing_bom_update_tools" DROP CONSTRAINT IF EXISTS "manufacturing_bom_update_tools_name_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_bom_update_tools_company_id_name_key" ON "manufacturing_bom_update_tools"("company_id", "name");

DROP INDEX IF EXISTS "manufacturing_item_lead_times_name_key";
DO $$ BEGIN ALTER TABLE "manufacturing_item_lead_times" DROP CONSTRAINT IF EXISTS "manufacturing_item_lead_times_name_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_item_lead_times_company_id_name_key" ON "manufacturing_item_lead_times"("company_id", "name");

DROP INDEX IF EXISTS "manufacturing_sales_forecasts_name_key";
DO $$ BEGIN ALTER TABLE "manufacturing_sales_forecasts" DROP CONSTRAINT IF EXISTS "manufacturing_sales_forecasts_name_key"; EXCEPTION WHEN undefined_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_sales_forecasts_company_id_name_key" ON "manufacturing_sales_forecasts"("company_id", "name");
