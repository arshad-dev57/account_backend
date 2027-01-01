CREATE TABLE "pos_estimates" (
  "id" TEXT PRIMARY KEY,
  "companyId" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "serial" SERIAL NOT NULL UNIQUE,
  "document" JSONB NOT NULL,
  "saleId" TEXT UNIQUE,
  "invoiceNumber" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("companyId", "requestId")
);
CREATE INDEX "pos_estimates_companyId_serial_idx" ON "pos_estimates" ("companyId", "serial");
