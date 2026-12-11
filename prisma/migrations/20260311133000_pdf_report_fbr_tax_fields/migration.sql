-- AlterTable
ALTER TABLE "pdf_report_settings" ADD COLUMN IF NOT EXISTS "company_phone" TEXT NOT NULL DEFAULT '';
ALTER TABLE "pdf_report_settings" ADD COLUMN IF NOT EXISTS "strn" TEXT NOT NULL DEFAULT '';
ALTER TABLE "pdf_report_settings" ADD COLUMN IF NOT EXISTS "ntn" TEXT NOT NULL DEFAULT '';
ALTER TABLE "pdf_report_settings" ADD COLUMN IF NOT EXISTS "fbr_enabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "pdf_report_settings" ADD COLUMN IF NOT EXISTS "fbr_testing_number" TEXT NOT NULL DEFAULT '';
