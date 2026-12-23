-- BOM planned labour/machine/overhead persistence, manual BOM overhead,
-- and workstation labour hour rate for operation costing.

ALTER TABLE "manufacturing_boms"
  ADD COLUMN IF NOT EXISTS "labour_cost" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_boms"
  ADD COLUMN IF NOT EXISTS "machine_cost" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_boms"
  ADD COLUMN IF NOT EXISTS "overhead_cost" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_boms"
  ADD COLUMN IF NOT EXISTS "planned_overhead_amount" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "manufacturing_work_centers"
  ADD COLUMN IF NOT EXISTS "labour_hour_rate" DOUBLE PRECISION NOT NULL DEFAULT 0;
