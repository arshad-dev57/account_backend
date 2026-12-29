ALTER TABLE legacy_ledger_entries ADD COLUMN IF NOT EXISTS snapshot_due_cents integer;
