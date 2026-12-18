const { Prisma } = require('@prisma/client');
const { stockKey } = require('./fifoReplay');
const { roundTo } = require('./inventoryMath');

async function readFifoBalances(tx, cutover, { productId, productIds, locationId, before } = {}) {
  const quantities = new Map();
  if ((before && before <= cutover.startsAt) || (productIds && !productIds.length)) return quantities;
  const requested = productIds && new Set(productIds);
  for (const layer of cutover.openings) {
    if ((requested && !requested.has(layer.productId)) || (productId && layer.productId !== productId) || (locationId && layer.locationId !== locationId)) continue;
    const key = stockKey(layer.productId, layer.locationId);
    const row = quantities.get(key) || { productId: layer.productId, locationId: layer.locationId, quantity: 0, value: 0 };
    row.quantity = roundTo(row.quantity + layer.quantity);
    row.value = roundTo(row.value + layer.quantity * layer.unitCost, 4);
    quantities.set(key, row);
  }
  const latest = await tx.$queryRaw`
    SELECT DISTINCT ON (m.product_id, m.location_id)
      m.product_id AS "productId", m.location_id AS "locationId", f.result
    FROM inventory_fifo_postings f JOIN stock_movements m ON f.movement_id = m.id
    WHERE f.company_id = ${cutover.companyId}
      ${productId ? Prisma.sql`AND m.product_id = ${productId}` : Prisma.empty}
      ${productIds ? Prisma.sql`AND m.product_id IN (${Prisma.join(productIds)})` : Prisma.empty}
      ${locationId ? Prisma.sql`AND m.location_id = ${locationId}` : Prisma.empty}
      ${before ? Prisma.sql`AND f.posting_date < ${before.toISOString()}::timestamp` : Prisma.empty}
    ORDER BY m.product_id, m.location_id, f.posting_date DESC, f.sequence DESC`;
  for (const row of latest) {
    quantities.set(stockKey(row.productId, row.locationId), {
      productId: row.productId, locationId: row.locationId, quantity: row.result.quantity, value: row.result.balanceValue,
    });
  }
  return quantities;
}

async function readFifoTransit(tx, companyId, productIds) {
  if (productIds && !productIds.length) return new Map();
  const rows = await tx.$queryRaw`
    SELECT f.input->>'productId' AS "productId",
      SUM(CASE WHEN f.input->>'kind' = 'dispatch'
          THEN (f.result->>'amount')::numeric ELSE -(f.result->>'amount')::numeric END) AS value
    FROM inventory_fifo_postings f
    WHERE f.company_id = ${companyId} AND f.input->>'kind' IN ('dispatch', 'receiveTransfer')
      ${productIds ? Prisma.sql`AND f.input->>'productId' IN (${Prisma.join(productIds)})` : Prisma.empty}
    GROUP BY f.input->>'productId'`;
  return new Map(rows.map((row) => [row.productId, Number(row.value)]));
}

module.exports = { readFifoBalances, readFifoTransit };
