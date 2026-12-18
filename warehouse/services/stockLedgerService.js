const { Prisma } = require('@prisma/client');
const { getFifoCutover } = require('./fifoPostingService');
const { readFifoBalances } = require('./fifoBalanceService');
const { roundTo } = require('./inventoryMath');
const { createCostLayers, costOf } = require('./stockLedgerCost');
const { grnReceiptUnitCost } = require('./grnReceiptCost');

const RECEIPTS = new Set([
  'OPENING_BALANCE', 'OPENING_ADJUSTMENT', 'PURCHASE_RECEIPT', 'SALES_RETURN', 'SALES_INVOICE_REVERSAL',
  'TRANSFER_IN', 'PRODUCTION_RECEIPT', 'STOCK_RECEIPT', 'TRANSFER_CANCEL',
]);
const ISSUES = new Set([
  'SALES_DELIVERY', 'SALES_INVOICE_ISSUE', 'TRANSFER_OUT', 'WRITE_OFF', 'PURCHASE_RETURN', 'PRODUCTION_CONSUMPTION',
  'STOCK_ISSUE', 'ADJUSTMENT_OUT', 'PURCHASE_RECEIPT_REVERSAL', 'DELIVERY', 'PURCHASE RETURN', 'OUT',
]);

function postingQuantity(movement) {
  const quantity = Math.abs(movement.baseQuantity ?? movement.quantity);
  const type = movement.movementType?.toUpperCase();
  if (RECEIPTS.has(type)) return quantity;
  if (ISSUES.has(type)) return -quantity;
  const legacy = movement.type.toUpperCase();
  if (legacy === 'STOCK_OUT' || ISSUES.has(legacy)) return -quantity;
  if (legacy === 'STOCK_IN' || RECEIPTS.has(legacy)) return quantity;
  return (movement.baseQuantity ?? movement.quantity) < 0 ? -quantity : quantity;
}

function parseDate(value) {
  if (!value) return undefined;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(+date) ||
      date.toISOString().slice(0, 10) !== value) {
    throw Object.assign(new Error('Use a valid posting date (YYYY-MM-DD).'), { statusCode: 400 });
  }
  return date;
}

function updateCost(movement, state, transfers, delta, age, entryValue) {
  const type = (movement.movementType || movement.type).toUpperCase();
  const key = movement.reference;
  if (delta < 0) {
    if (movement.reversalOfId || ['PURCHASE_RETURN', 'PURCHASE RETURN', 'PURCHASE_RECEIPT_REVERSAL'].includes(type) ||
        movement.reason?.startsWith('Reversal of Purchase Invoice')) {
      state.layers.markUnknown();
    }
    const issued = state.layers.issue(-delta);
    if (key && type === 'TRANSFER_OUT') {
      if (!transfers.has(key)) transfers.set(key, createCostLayers());
      transfers.get(key).receive(issued);
    }
    const cost = costOf(issued);
    return cost == null ? null : -cost;
  }
  if (delta === 0) return movement.totalValue === 0 ? 0 : null;

  const transferred = ['TRANSFER_IN', 'TRANSFER_CANCEL'].includes(type);
  const layers = transferred && transfers.has(key)
    ? transfers.get(key).issue(delta)
    : [{ quantity: delta, rate: !transferred && entryValue != null ? entryValue / delta : null, age }];
  // A receipt first fills any earlier uncosted issue. It cannot recreate the historical issue cost.
  if (state.quantity < 0) {
    const receipt = createCostLayers();
    receipt.receive(layers);
    receipt.issue(-state.quantity);
    state.layers.receive(receipt.issue(Math.max(0, delta + state.quantity)));
  } else {
    state.layers.receive(layers);
  }
  return costOf(layers);
}

function movementKey(productId, locationId) {
  return JSON.stringify([productId, locationId]);
}

async function readInitialSnapshots(tx, companyId, { productId, locationId }) {
  const firstPostings = await tx.$queryRaw`
    SELECT DISTINCT ON (product_id, location_id)
      product_id AS "productId", location_id AS "locationId", type,
      movement_type AS "movementType", quantity, base_quantity AS "baseQuantity",
      previous_stock AS "previousStock", new_stock AS "newStock", id
    FROM stock_movements
    WHERE company_id = ${companyId} AND status = 'Completed' AND location_id IS NOT NULL
      ${productId ? Prisma.sql`AND product_id = ${productId}` : Prisma.empty}
      ${locationId ? Prisma.sql`AND location_id = ${locationId}` : Prisma.empty}
    ORDER BY product_id, location_id, created_at, id`;
  return new Map(firstPostings
    .filter((posting) => posting.previousStock > 0 &&
      roundTo(posting.newStock - posting.previousStock) === roundTo(postingQuantity(posting)))
    .map((posting) => [movementKey(posting.productId, posting.locationId), posting]));
}

async function loadHistoricalGrns(tx, companyId, movements, documents) {
  const needed = [...new Set(movements.filter((movement) =>
    movement.type === 'Goods Receiving' && movement.reference && movement.unitCost == null &&
    movement.totalValue == null && !documents.has(movement.reference)
  ).map((movement) => movement.reference))];
  if (!needed.length) return;
  const grns = await tx.goodsReceiving.findMany({
    where: {
      companyId, grnNumber: { in: needed }, confirmedAt: { not: null },
      isDeleted: false, status: { in: ['Fully Received', 'Partially Received'] },
    },
    include: { items: { include: { purchaseOrderItem: { include: { purchaseOrder: true } } } } },
  });
  for (const reference of needed) documents.set(reference, null);
  for (const grn of grns) documents.set(grn.grnNumber, grn);
}

function historicalGrnCost(grn, movement, quantity) {
  if (!grn || movement.type !== 'Goods Receiving' || quantity <= 0) return null;
  if (grn.locationId && grn.locationId !== movement.locationId) return null;
  const lines = grn.items.filter((item) =>
    item.productId === movement.productId && roundTo(item.receivingQuantity) === quantity);
  // Match only an unambiguous document line, and leave old rounded quantities unresolved.
  return lines.length === 1 ? grnReceiptUnitCost(grn, lines[0]) : null;
}

async function readStockLedger(tx, companyId, query) {
  const { productId, locationId, startDate, endDate, voucher, costing } = query;
  if ([productId, locationId, startDate, endDate, voucher, costing, query.export].some(
    (value) => value != null && typeof value !== 'string'
  )) {
    throw Object.assign(new Error('Invalid Stock Ledger filters.'), { statusCode: 400 });
  }
  const start = parseDate(startDate);
  const end = parseDate(endDate);
  if (start && end && start > end) {
    throw Object.assign(new Error('From Posting Date must be on or before To Posting Date.'), { statusCode: 400 });
  }
  if (end) end.setUTCDate(end.getUTCDate() + 1);
  const cutover = await getFifoCutover(tx, companyId);
  const liveFifo = Boolean(cutover && (!end || end > cutover.startsAt));
  const fifo = costing === 'fifo' && !liveFifo;
  if (fifo && !productId) {
    throw Object.assign(new Error('Select an item to preview FIFO costing.'), { statusCode: 400 });
  }
  const product = productId ? await tx.product.findFirst({
    where: { id: productId, companyId },
    select: { id: true, name: true, sku: true, stockUnitName: true, currentStock: true },
  }) : null;
  if (productId && !product) {
    throw Object.assign(new Error('Item not found.'), { statusCode: 404 });
  }

  const limit = Math.min(500, Math.max(1, parseInt(query.limit, 10) || 50));
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const offset = (page - 1) * limit;
  const voucherFilter = String(voucher || '').trim().toLowerCase();
  const data = [];
  const balances = new Map();
  const initialSnapshots = await readInitialSnapshots(tx, companyId, {
    productId, locationId: fifo ? undefined : locationId,
  });
  const documents = new Map();
  const inferredOpening = new Set();
  const transfers = new Map();
  let openingBalance = 0;
  let closingBalance = 0;
  let totalIn = 0;
  let totalOut = 0;
  let openingValue = 0;
  let closingValue = 0;
  let openingValueKnown = fifo;
  let closingValueKnown = fifo;
  let incompleteCost = false;
  let total = 0;
  let age = 0;
  let cursor;

  while (true) {
    const movements = await tx.$queryRaw`
      SELECT * FROM (
        SELECT m.id, m.product_id AS "productId", m.product_name AS "productName",
               m.location_id AS "locationId", m.from_location_id AS "fromLocationId",
               m.to_location_id AS "toLocationId", m.type, m.movement_type AS "movementType",
               m.quantity, m.base_quantity AS "baseQuantity", m.unit_cost AS "unitCost",
               m.total_value AS "totalValue", m.reference, m.reason, m.purchase_id AS "purchaseId",
               m.reversal_of_id AS "reversalOfId", m.supplier_name AS "supplierName",
               m.customer_name AS "customerName",
               CASE WHEN m.movement_type = 'PRODUCTION_RECEIPT' THEN m.notes END AS notes,
               CASE WHEN m.type = 'Delivery' OR m.movement_type = 'SALES_DELIVERY' THEN NOT EXISTS (
                 SELECT 1 FROM deliveries d
                 WHERE d.company_id = m.company_id AND d.delivery_number = m.reference
                   AND d.is_deleted = false
               ) ELSE false END AS "sourceDocumentMissing",
               COALESCE(m.movement_date, m.created_at) AS "movementDate",
               f.result AS "fifoResult",
               m.created_at AS "createdAt", p.sku, p.stock_unit_name AS "uom",
               CASE WHEN LOWER(m.type) = 'transfer_out' OR m.movement_type = 'TRANSFER_OUT' THEN 0
                    WHEN LOWER(m.type) IN ('transfer_in', 'transfer_cancel') OR m.movement_type = 'TRANSFER_IN'
                    THEN 2 ELSE 1 END AS "tieOrder"
        FROM stock_movements m
        LEFT JOIN inventory_fifo_postings f ON f.movement_id = m.id
        LEFT JOIN products p ON p.id = m.product_id AND p.company_id = m.company_id
        WHERE m.company_id = ${companyId} AND m.status = 'Completed'
          ${productId ? Prisma.sql`AND m.product_id = ${productId}` : Prisma.empty}
          ${locationId && !fifo ? Prisma.sql`AND m.location_id = ${locationId}` : Prisma.empty}
          ${end ? Prisma.sql`AND COALESCE(m.movement_date, m.created_at) < ${end.toISOString()}::timestamp` : Prisma.empty}
      ) AS history
      ${cursor ? Prisma.sql`WHERE ("movementDate", "createdAt", "tieOrder", id) >
        (${cursor.movementDate.toISOString()}::timestamp, ${cursor.createdAt.toISOString()}::timestamp,
         ${cursor.tieOrder}, ${cursor.id})` : Prisma.empty}
      ORDER BY "movementDate", "createdAt", "tieOrder", id
      LIMIT 2000`;
    await loadHistoricalGrns(tx, companyId, movements, documents);
    for (const movement of movements) {
      age++;
      const key = movementKey(movement.productId, movement.locationId);
      const inScope = !locationId || movement.locationId === locationId;
      if (!balances.has(key)) {
        const initial = initialSnapshots.get(key);
        const initialQuantity = initial?.previousStock ?? 0;
        const layers = fifo ? createCostLayers() : null;
        if (initialQuantity) {
          layers?.receive([{ quantity: initialQuantity, rate: null, age: -1 }]);
          if (inScope) inferredOpening.add(initial.id);
        }
        balances.set(key, {
          quantity: initialQuantity, openingQuantity: initialQuantity,
          openingValue: initialQuantity ? null : 0, locationId: movement.locationId, layers,
        });
      }
      const state = balances.get(key);
      const delta = roundTo(postingQuantity(movement));
      const sourceCost = movement.totalValue == null && movement.unitCost == null
        ? historicalGrnCost(documents.get(movement.reference), movement, delta) : null;
      const unitCost = movement.unitCost ?? sourceCost;
      const postedValue = movement.totalValue != null
        ? Math.abs(movement.totalValue)
        : unitCost != null && delta !== 0
          ? roundTo(Math.abs(delta) * unitCost, 4) : null;
      const valueChange = fifo ? updateCost(movement, state, transfers, delta, age, postedValue)
        : postedValue == null ? null : delta < 0 ? -postedValue : postedValue;
      state.quantity = roundTo(state.quantity + delta);
      const balanceValue = movement.fifoResult?.balanceValue ?? (fifo ? state.layers.balanceValue(state.quantity) : null);

      if (start && movement.movementDate < start) {
        state.openingQuantity = state.quantity;
        state.openingValue = balanceValue;
        continue;
      }
      if (!inScope) continue;
      if (valueChange == null) incompleteCost = true;
      if (productId) {
        totalIn += Math.max(delta, 0);
        totalOut += Math.max(-delta, 0);
      }
      if (voucherFilter && !movement.reference?.toLowerCase().includes(voucherFilter)) continue;

      if (query.export === 'all' || (total >= offset && data.length < limit)) {
        data.push({
          ...movement,
          fifoResult: undefined,
          sourceCost: sourceCost != null,
          qtyIn: Math.max(delta, 0),
          qtyOut: Math.max(-delta, 0),
          balance: movement.fifoResult?.quantity ?? state.quantity,
          balanceValue,
          valueChange,
          transactionRate: delta !== 0 && valueChange != null ? Math.abs(valueChange / delta) : null,
        });
      }
      total++;
    }
    if (movements.length < 2000) break;
    cursor = movements.at(-1);
  }

  if (productId) {
    for (const state of balances.values()) {
      if (locationId && state.locationId !== locationId) continue;
      openingBalance += state.openingQuantity;
      closingBalance += state.quantity;
      if (!fifo) continue;
      const value = state.layers.balanceValue(state.quantity);
      openingValueKnown &&= state.openingValue != null;
      closingValueKnown &&= value != null;
      openingValue += state.openingValue ?? 0;
      closingValue += value ?? 0;
    }
  }

  if (liveFifo && productId) {
    const before = start && start > cutover.startsAt
      ? await readFifoBalances(tx, cutover, { productId, locationId, before: start })
      : null;
    const after = await readFifoBalances(tx, cutover, { productId, locationId, before: end });
    closingValue = [...after.values()].reduce((total, row) => total + row.value, 0);
    closingBalance = [...after.values()].reduce((total, row) => total + row.quantity, 0);
    closingValueKnown = true;
    if (before) {
      openingBalance = [...before.values()].reduce((total, row) => total + row.quantity, 0);
      openingValue = [...before.values()].reduce((total, row) => total + row.value, 0);
      openingValueKnown = true;
    }
  }

  let reconciliation = null;
  if (productId) {
    const laterPostings = end && await tx.$queryRaw`
      SELECT EXISTS (
        SELECT 1 FROM stock_movements
        WHERE company_id = ${companyId} AND product_id = ${productId} AND status = 'Completed'
          ${locationId ? Prisma.sql`AND location_id = ${locationId}` : Prisma.empty}
          AND COALESCE(movement_date, created_at) >= ${end.toISOString()}::timestamp
      ) AS "exists"`;
    if (!laterPostings || !laterPostings[0].exists) {
      const current = locationId
        ? await tx.productStock.findFirst({ where: { companyId, productId, locationId }, select: { currentStock: true } })
        : product;
      const onHand = current?.currentStock ?? 0;
      reconciliation = { onHand, difference: roundTo(onHand - closingBalance) };
    }
  }

  return {
    product,
    data,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    summary: {
      openingBalance: productId ? roundTo(openingBalance) : null,
      closingBalance: productId ? roundTo(closingBalance) : null,
      totalIn: productId ? roundTo(totalIn) : null,
      totalOut: productId ? roundTo(totalOut) : null,
      openingValue: openingValueKnown ? roundTo(openingValue, 4) : null,
      closingValue: closingValueKnown ? roundTo(closingValue, 4) : null,
      liveFifo,
      inferredOpening: inferredOpening.size > 0,
      reconciliation,
      incompleteCost: fifo && (incompleteCost || !openingValueKnown || !closingValueKnown),
    },
  };
}

module.exports = { readStockLedger, postingQuantity };
