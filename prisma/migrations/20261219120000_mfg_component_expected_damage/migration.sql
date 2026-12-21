-- Per-component expected raw-material damage / wastage.
-- Old BOM rows stay at 0. Percent scrap already saved on a component is treated as percent mode.

ALTER TABLE "manufacturing_bom_components"
  ADD COLUMN IF NOT EXISTS "expected_damage_mode" TEXT NOT NULL DEFAULT 'none';
ALTER TABLE "manufacturing_bom_components"
  ADD COLUMN IF NOT EXISTS "expected_damage_qty" DOUBLE PRECISION NOT NULL DEFAULT 0;

UPDATE "manufacturing_bom_components"
SET "expected_damage_mode" = 'percent'
WHERE COALESCE("scrap_percentage", 0) > 0
  AND COALESCE("expected_damage_qty", 0) = 0
  AND COALESCE("expected_damage_mode", 'none') = 'none';

ALTER TABLE "manufacturing_material_reservations"
  ADD COLUMN IF NOT EXISTS "normal_quantity" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_material_reservations"
  ADD COLUMN IF NOT EXISTS "expected_damage_quantity" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_material_reservations"
  ADD COLUMN IF NOT EXISTS "actual_consumed_quantity" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_material_reservations"
  ADD COLUMN IF NOT EXISTS "actual_damaged_quantity" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "manufacturing_material_reservations"
  ADD COLUMN IF NOT EXISTS "usage_recorded" BOOLEAN NOT NULL DEFAULT false;

-- Released / completed orders keep their snapshotted required qty as the normal qty
-- when the new breakdown columns are still empty.
UPDATE "manufacturing_material_reservations"
SET "normal_quantity" = "required_quantity"
WHERE COALESCE("normal_quantity", 0) = 0
  AND COALESCE("expected_damage_quantity", 0) = 0
  AND COALESCE("required_quantity", 0) > 0;
