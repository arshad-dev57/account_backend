-- CreateTable
CREATE TABLE "legacy_parties" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "legacy_party_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "phone" TEXT,
    "address" TEXT,
    "legacy_name_type" INTEGER NOT NULL DEFAULT 1,
    "credit_limit" DECIMAL(18,4),
    "imported_balance" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "customer_id" TEXT,
    "supplier_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "legacy_parties_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legacy_ledger_entries" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "party_id" TEXT NOT NULL,
    "legacy_party_id" INTEGER NOT NULL,
    "legacy_txn_id" INTEGER NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "type" TEXT NOT NULL,
    "ref_no" TEXT,
    "debit" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "credit" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "running_balance" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "description" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "legacy_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legacy_ledger_items" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "entry_id" TEXT NOT NULL,
    "legacy_line_id" INTEGER NOT NULL,
    "legacy_txn_id" INTEGER NOT NULL,
    "legacy_item_id" INTEGER NOT NULL,
    "item_name" TEXT NOT NULL,
    "quantity" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "unit_price" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "line_total" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "tax" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "discount" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "legacy_unit_id" INTEGER,
    "unit_name" TEXT,

    CONSTRAINT "legacy_ledger_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "legacy_parties_company_id_customer_id_idx" ON "legacy_parties"("company_id", "customer_id");

-- CreateIndex
CREATE INDEX "legacy_parties_company_id_supplier_id_idx" ON "legacy_parties"("company_id", "supplier_id");

-- CreateIndex
CREATE INDEX "legacy_parties_company_id_role_idx" ON "legacy_parties"("company_id", "role");

-- CreateIndex
CREATE UNIQUE INDEX "legacy_parties_company_id_legacy_party_id_key" ON "legacy_parties"("company_id", "legacy_party_id");

-- CreateIndex
CREATE INDEX "legacy_ledger_entries_company_id_party_id_date_legacy_txn_i_idx" ON "legacy_ledger_entries"("company_id", "party_id", "date", "legacy_txn_id");

-- CreateIndex
CREATE INDEX "legacy_ledger_entries_company_id_legacy_party_id_date_legac_idx" ON "legacy_ledger_entries"("company_id", "legacy_party_id", "date", "legacy_txn_id");

-- CreateIndex
CREATE UNIQUE INDEX "legacy_ledger_entries_company_id_legacy_txn_id_key" ON "legacy_ledger_entries"("company_id", "legacy_txn_id");

-- CreateIndex
CREATE INDEX "legacy_ledger_items_company_id_entry_id_idx" ON "legacy_ledger_items"("company_id", "entry_id");

-- CreateIndex
CREATE INDEX "legacy_ledger_items_company_id_legacy_txn_id_idx" ON "legacy_ledger_items"("company_id", "legacy_txn_id");

-- CreateIndex
CREATE INDEX "legacy_ledger_items_company_id_legacy_unit_id_idx" ON "legacy_ledger_items"("company_id", "legacy_unit_id");

-- CreateIndex
CREATE UNIQUE INDEX "legacy_ledger_items_company_id_legacy_line_id_key" ON "legacy_ledger_items"("company_id", "legacy_line_id");

-- AddForeignKey
ALTER TABLE "legacy_parties" ADD CONSTRAINT "legacy_parties_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy_parties" ADD CONSTRAINT "legacy_parties_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy_parties" ADD CONSTRAINT "legacy_parties_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy_ledger_entries" ADD CONSTRAINT "legacy_ledger_entries_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy_ledger_entries" ADD CONSTRAINT "legacy_ledger_entries_party_id_fkey" FOREIGN KEY ("party_id") REFERENCES "legacy_parties"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy_ledger_items" ADD CONSTRAINT "legacy_ledger_items_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy_ledger_items" ADD CONSTRAINT "legacy_ledger_items_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "legacy_ledger_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

