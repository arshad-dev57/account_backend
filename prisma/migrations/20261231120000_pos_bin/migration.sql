CREATE TABLE "pos_bin_entries" (
  "company_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "entity_id" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "state" JSONB NOT NULL,
  "deleted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "purged_at" TIMESTAMP(3),
  PRIMARY KEY ("company_id", "kind", "entity_id")
);
CREATE INDEX "pos_bin_entries_company_id_kind_purged_at_deleted_at_idx"
  ON "pos_bin_entries" ("company_id", "kind", "purged_at", "deleted_at");
