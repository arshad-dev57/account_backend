const { adjustLocationStock } = require('./locationService');
const { roundTo } = require('./inventoryMath');
const { getFifoCutover, postFifoEvent } = require('./fifoPostingService');
const { fifoError } = require('./fifoReplay');

async function recordStockMovement(tx, { delta, quantity = delta, unitCost, fifo, ...movement }, stock, cutover = null) {
  const baseQuantity = Math.abs(delta);
  if (cutover && !fifo) throw fifoError('This stock operation has no FIFO posting rule.');
  if (cutover && roundTo(stock.newLocationStock - stock.previousLocationStock) !== roundTo(delta)) {
    throw fifoError('FIFO stock change differs from the movement quantity.');
  }
  const row = await tx.stockMovement.create({
    data: {
      ...movement,
      quantity,
      baseQuantity,
      previousStock: stock.previousLocationStock,
      newStock: stock.newLocationStock,
      unitCost: cutover ? null : unitCost ?? null,
      totalValue: cutover || unitCost == null ? null : roundTo(unitCost * baseQuantity, 4),
      status: 'Completed',
    },
  });
  if (!cutover) return row;

  const posting = await postFifoEvent(tx, cutover, {
    postingKey: movement.idempotencyKey || row.id,
    postingDate: movement.movementDate || row.createdAt,
    userId: row.createdBy,
    movementId: row.id,
    input: {
      productId: row.productId, locationId: row.locationId, quantity: baseQuantity,
      reference: row.reference, ...fifo,
    },
  });
  return { ...row, unitCost: posting.result.amount / baseQuantity, totalValue: posting.result.amount, fifoPostingId: posting.id };
}

async function postStockMovement(tx, { delta, stockOptions, ...movement }) {
  const cutover = await getFifoCutover(tx, movement.companyId, { lock: true });
  if (cutover && !movement.fifo) throw fifoError('This stock operation has no FIFO posting rule.');
  if (movement.idempotencyKey) {
    const existing = await tx.stockMovement.findFirst({
      where: { companyId: movement.companyId, idempotencyKey: movement.idempotencyKey },
      include: { fifoPosting: { select: { id: true } } },
    });
    if (existing) {
      if (existing.productId !== movement.productId || existing.locationId !== movement.locationId ||
          existing.baseQuantity !== Math.abs(delta) || existing.type !== movement.type) {
        throw fifoError('Stock posting key was already used for another movement.', 'FIFO_DUPLICATE_KEY');
      }
      return { ...existing, fifoPostingId: existing.fifoPosting?.id };
    }
  }

  const stock = await adjustLocationStock(tx, {
    ...stockOptions,
    companyId: movement.companyId,
    productId: movement.productId,
    productName: movement.productName,
    locationId: movement.locationId,
    delta,
    ...(cutover ? { fifoAuthorized: true, allowNegative: false, absorbLegacyStock: false } : {}),
  });
  return recordStockMovement(tx, { ...movement, delta }, stock, cutover);
}

async function restoreFifoIssues(tx, { companyId, productId, originalReference, originalReason, sourceOrderId, quantity, ...movement }) {
  const sources = await tx.inventoryFifoPosting.findMany({
    where: {
      companyId,
      movement: {
        productId,
        ...(sourceOrderId ? { stockDetails: { path: ['salesOrderId'], equals: sourceOrderId } } : { reference: originalReference }),
        ...(originalReason ? { reason: originalReason } : {}),
      },
      input: { path: ['kind'], equals: 'issue' },
    },
    orderBy: [{ postingDate: 'asc' }, { sequence: 'asc' }],
  });
  let remaining = quantity;
  for (const source of sources) {
    if (!remaining) break;
    const restorations = await tx.inventoryFifoPosting.findMany({
      where: { companyId, input: { path: ['sourceId'], equals: source.id } },
      select: { input: true },
    });
    const restored = restorations.reduce((sum, row) => sum + row.input.quantity, 0);
    const actual = Math.min(remaining, roundTo(source.input.quantity - restored));
    if (actual <= 0) continue;
    await postStockMovement(tx, {
      ...movement,
      companyId, productId, locationId: source.input.locationId,
      type: 'stock_in', movementType: 'SALES_RETURN', delta: actual,
      reversalOfId: source.movementId,
      fifo: { kind: 'restore', sourceId: source.id },
    });
    remaining = roundTo(remaining - actual);
  }
  if (remaining) throw fifoError('Original sale issue layers are missing or the return exceeds the quantity issued.');
}

module.exports = { postStockMovement, recordStockMovement, restoreFifoIssues };
