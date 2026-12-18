CREATE TABLE "inventory_fifo_cutovers" (
  "company_id" TEXT PRIMARY KEY,
  "starts_at" TIMESTAMP(3) NOT NULL,
  "approved_by" TEXT NOT NULL,
  "approval_reference" TEXT NOT NULL,
  "accounts" JSONB NOT NULL,
  "openings" JSONB NOT NULL DEFAULT '[]',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "inventory_fifo_postings" (
  "id" TEXT PRIMARY KEY,
  "company_id" TEXT NOT NULL REFERENCES "inventory_fifo_cutovers"("company_id") ON DELETE RESTRICT,
  "sequence" BIGSERIAL NOT NULL UNIQUE,
  "posting_date" TIMESTAMP(3) NOT NULL,
  "movement_id" TEXT UNIQUE REFERENCES "stock_movements"("id") ON DELETE RESTRICT,
  "posting_key" TEXT NOT NULL,
  "input" JSONB NOT NULL,
  "result" JSONB,
  UNIQUE ("company_id", "posting_key")
);
CREATE INDEX "inventory_fifo_postings_company_id_posting_date_sequence_idx"
  ON "inventory_fifo_postings"("company_id", "posting_date", "sequence");

CREATE TABLE "inventory_fifo_revisions" (
  "id" TEXT PRIMARY KEY,
  "posting_id" TEXT NOT NULL REFERENCES "inventory_fifo_postings"("id") ON DELETE RESTRICT,
  "trigger_id" TEXT NOT NULL REFERENCES "inventory_fifo_postings"("id") ON DELETE RESTRICT,
  "journal_id" TEXT UNIQUE REFERENCES "journal_entries"("id") ON DELETE RESTRICT,
  "previous_result" JSONB,
  "new_result" JSONB NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "inventory_fifo_revisions_posting_id_idx" ON "inventory_fifo_revisions"("posting_id");

-- Fail closed if an alternate writer changes physical stock without cost layers.
CREATE FUNCTION assert_fifo_on_hand() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  tenant TEXT;
  item TEXT;
  warehouse TEXT;
  stock_qty DOUBLE PRECISION;
  ledger_qty DOUBLE PRECISION;
  opening_layers JSONB;
BEGIN
  IF TG_OP = 'DELETE' THEN
    tenant := OLD.company_id;
  ELSE
    tenant := NEW.company_id;
  END IF;
  SELECT openings INTO opening_layers FROM inventory_fifo_cutovers WHERE company_id = tenant;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF TG_TABLE_NAME = 'products' THEN
    item := NEW.id;
    SELECT current_stock INTO stock_qty FROM products WHERE id = item;
    SELECT COALESCE(SUM(current_stock), 0) INTO ledger_qty FROM product_stocks WHERE product_id = item AND company_id = tenant;
  ELSE
    IF TG_OP = 'DELETE' THEN
      item := OLD.product_id;
      warehouse := OLD.location_id;
    ELSE
      item := NEW.product_id;
      warehouse := NEW.location_id;
    END IF;
    SELECT current_stock INTO stock_qty FROM product_stocks WHERE product_id = item AND location_id = warehouse AND company_id = tenant;
    SELECT (f.result->>'quantity')::DOUBLE PRECISION INTO ledger_qty
      FROM inventory_fifo_postings f JOIN stock_movements m ON m.id = f.movement_id
      WHERE f.company_id = tenant AND m.product_id = item AND m.location_id = warehouse
      ORDER BY f.posting_date DESC, f.sequence DESC LIMIT 1;
    IF NOT FOUND THEN
      SELECT COALESCE(SUM((layer->>'quantity')::DOUBLE PRECISION), 0) INTO ledger_qty
      FROM jsonb_array_elements(opening_layers) layer
      WHERE layer->>'locationId' = warehouse AND layer->>'productId' = item;
    END IF;
  END IF;

  IF ABS(COALESCE(stock_qty, 0) - COALESCE(ledger_qty, 0)) > 0.0000005 THEN
    RAISE EXCEPTION 'Physical stock and FIFO allocations do not reconcile' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER fifo_stock_quantity
AFTER INSERT OR UPDATE OF current_stock OR DELETE ON product_stocks
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_fifo_on_hand();

CREATE CONSTRAINT TRIGGER fifo_product_quantity
AFTER INSERT OR UPDATE OF current_stock ON products
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_fifo_on_hand();

CREATE FUNCTION assert_fifo_movement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'Completed'
     AND NOT (NEW.type = 'wastage' AND NEW.previous_stock = NEW.new_stock)
     AND EXISTS (
       SELECT 1 FROM inventory_fifo_cutovers c
       WHERE c.company_id = NEW.company_id AND NEW.created_at >= c.starts_at
     )
     AND NOT EXISTS (SELECT 1 FROM inventory_fifo_postings p WHERE p.movement_id = NEW.id) THEN
    RAISE EXCEPTION 'Completed movement is missing its FIFO posting' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER fifo_completed_movement
AFTER INSERT OR UPDATE OF status ON stock_movements
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_fifo_movement();
