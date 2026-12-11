-- Extra letterhead phones / fax for quotation print header grid
ALTER TABLE "quotation_settings" ADD COLUMN IF NOT EXISTS "phone_tertiary" TEXT NOT NULL DEFAULT '';
ALTER TABLE "quotation_settings" ADD COLUMN IF NOT EXISTS "fax_number" TEXT NOT NULL DEFAULT '';
