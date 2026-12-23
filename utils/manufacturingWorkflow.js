'use strict';

const {
  adjustLocationStock,
  reserveLocationStock,
  releaseLocationReservation
} = require('../warehouse/services/locationService');
const {
  postStockInAccounting,
  postStockOutAccounting
} = require('../warehouse/services/stockAccountingService');
const { recordStockMovement } = require('../warehouse/services/stockPostingService');
const { getFifoCutover, postFifoEvent } = require('../warehouse/services/fifoPostingService');
const { fifoError } = require('../warehouse/services/fifoReplay');
const { toNum, emptyToNull } = require('./manufacturingAccess');

const ORDER_TRANSITIONS = {
  Draft: ['Released', 'Cancelled'],
  Planned: ['Released', 'Cancelled'],
  Released: ['In Progress', 'Paused', 'Cancelled', 'Partially Completed', 'Completed', 'Closed Short'],
  'In Progress': ['Paused', 'Completed', 'Partially Completed', 'Cancelled', 'Closed Short'],
  Paused: ['In Progress', 'Cancelled', 'Completed', 'Partially Completed', 'Closed Short'],
  'Partially Completed': ['Partially Completed', 'Completed', 'Closed Short', 'Cancelled'],
  Completed: ['Closed', 'Cancelled'],
  'Closed Short': ['Cancelled'],
  Closed: [],
  Cancelled: []
};

const STATUS_ALIASES = {
  InProgress: 'In Progress',
  inprogress: 'In Progress',
  'in progress': 'In Progress',
};

function canonicalStatus(status) {
  const raw = String(status || '');
  return STATUS_ALIASES[raw] || STATUS_ALIASES[raw.toLowerCase()] || raw;
}

const SOURCE_WAREHOUSE_REQUIRED =
  'Source warehouse is required before releasing a manufacturing order. Set the source warehouse and try again.';
const SOURCE_WAREHOUSE_STOCK_MISSING =
  'Source warehouse is missing on this manufacturing order. Set a source warehouse to see on-hand stock and issue materials.';

function resolveMaterialWarehouseId(order, reservation) {
  return emptyToNull(reservation?.locationId)
    || emptyToNull(order?.sourceWarehouseId)
    || emptyToNull(order?.locationId)
    || null;
}

/** Normalize stock qty — keep fractional manufacturing units (kg, L, m). */
function stockQty(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return 0;
  return Math.round(Math.abs(n) * 1e6) / 1e6;
}

function accountedOutput(row) {
  return Number(row?.completedQuantity || 0) + Number(row?.scrapQuantity || 0) + Number(row?.rejectedQuantity || 0);
}

function isOperationReportComplete(row, planned) {
  return accountedOutput(row) + 1e-9 >= Number(planned || 0);
}

function resolveOperationReport(incoming, previous) {
  if (accountedOutput(incoming) > 0 || !previous) return incoming;
  if (previous.status !== 'Completed' || accountedOutput(previous) <= 0) return incoming;
  return {
    completedQuantity: Number(previous.completedQuantity || 0),
    scrapQuantity: Number(previous.scrapQuantity || 0),
    rejectedQuantity: Number(previous.rejectedQuantity || 0),
    downtime: incoming.downtime
  };
}

function rollupOrderFromWorkOrders(order, workOrders) {
  const planned = Number(order?.plannedQuantity || 0);
  const ops = [...(workOrders || [])].sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0));
  const withOutput = ops.filter((row) => accountedOutput(row) > 0);
  const last = withOutput[withOutput.length - 1];
  const reportedGood = last ? Number(last.completedQuantity || 0) : 0;
  const produced = Math.max(Number(order?.producedQuantity || 0), reportedGood);
  const scrap = last ? Number(last.scrapQuantity || 0) : Number(order?.scrapQuantity || 0);
  const rejected = last ? Number(last.rejectedQuantity || 0) : Number(order?.rejectedQuantity || 0);
  return {
    producedQuantity: produced,
    scrapQuantity: scrap,
    rejectedQuantity: rejected,
    remainingQuantity: Math.max(0, planned - produced)
  };
}

function issuedReservationQty(reservation) {
  if (reservation?.issuedQuantity != null && reservation.issuedQuantity !== '') {
    return Number(reservation.issuedQuantity || 0);
  }
  return (reservation?.materialIssues || []).reduce((sum, row) => sum + Number(row.issuedQuantity || 0), 0);
}

function materialsIssueComplete(reservations) {
  const rows = reservations || [];
  if (!rows.length) return true;
  return rows.every((row) => issuedReservationQty(row) + 1e-9 >= Number(row.requiredQuantity || 0));
}

function allWorkOrdersComplete(workOrders) {
  const ops = workOrders || [];
  return ops.length > 0 && ops.every((row) => String(row.status || '') === 'Completed');
}

function shopFloorCompletionReady(order, workOrders, reservations) {
  const rolled = rollupOrderFromWorkOrders(order, workOrders);
  const planned = Number(order?.plannedQuantity || 0);
  if (planned <= 0) return false;
  if (!allWorkOrdersComplete(workOrders)) return false;
  if (rolled.remainingQuantity > 0) return false;
  return rolled.producedQuantity + 1e-9 >= planned;
}

function fgReceiptCap(order) {
  const planned = Number(order?.plannedQuantity || 0);
  const already = Number(order?.producedQuantity || 0);
  const remainingToProduce = Math.max(0, planned - already);
  return order?.inventoryPosted ? remainingToProduce : Math.max(remainingToProduce, already);
}

function roundMfgQty(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return 0;
  return Math.round(n * 1e6) / 1e6;
}

function mfgError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function damageSpec(component = {}) {
  const qty = Number(component.expectedDamageQty ?? component.expectedDamageQuantity ?? 0);
  const pct = Number(component.scrapPercentage ?? component.scrapPct ?? 0);
  let mode = String(component.expectedDamageMode || '').trim().toLowerCase();
  if (!['none', 'qty', 'percent'].includes(mode)) mode = '';
  if (!mode) {
    if (qty > 0 && pct > 0) mode = 'conflict';
    else if (qty > 0) mode = 'qty';
    else if (pct > 0) mode = 'percent';
    else mode = 'none';
  }
  return { mode, qty: Number.isFinite(qty) ? qty : 0, pct: Number.isFinite(pct) ? pct : 0 };
}

function assertNonNegativeQty(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw mfgError(`${label} cannot be negative`);
  }
  return n;
}

function assertComponentDamage(component = {}, label = 'Component') {
  const name = component.componentName || component.productName || label;
  const quantity = Number(component.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw mfgError(`${name}: quantity must be greater than 0`);
  }
  const uom = String(component.unitOfMeasure || component.unit || '').trim();
  if (!uom) throw mfgError(`${name}: unit of measure is required`);
  const spec = damageSpec(component);
  assertNonNegativeQty(spec.qty, `${name}: expected damage quantity`);
  assertNonNegativeQty(spec.pct, `${name}: expected damage percent`);
  if (spec.mode === 'conflict' || (spec.qty > 0 && spec.pct > 0)) {
    throw mfgError(`${name}: enter expected damage as a fixed quantity or a percentage, not both`);
  }
  if (spec.mode === 'qty' && spec.pct > 0) {
    throw mfgError(`${name}: enter expected damage as a fixed quantity or a percentage, not both`);
  }
  if (spec.mode === 'percent' && spec.qty > 0) {
    throw mfgError(`${name}: enter expected damage as a fixed quantity or a percentage, not both`);
  }
  if (!['none', 'qty', 'percent'].includes(spec.mode)) {
    throw mfgError(`${name}: expected damage mode must be none, qty, or percent`);
  }
  return spec;
}

function normalizeDamageFields(component = {}) {
  const spec = damageSpec(component);
  if (spec.mode === 'qty') {
    return {
      expectedDamageMode: 'qty',
      expectedDamageQty: roundMfgQty(spec.qty),
      scrapPercentage: 0
    };
  }
  if (spec.mode === 'percent') {
    return {
      expectedDamageMode: 'percent',
      expectedDamageQty: 0,
      scrapPercentage: roundMfgQty(spec.pct)
    };
  }
  return {
    expectedDamageMode: 'none',
    expectedDamageQty: 0,
    scrapPercentage: 0
  };
}

function processLossMultiplier(percentage) {
  const pct = Number(percentage) || 0;
  if (!(pct > 0) || pct >= 100) return 1;
  return 100 / (100 - pct);
}

function processLossOptions(bomOrPct) {
  const pct = bomOrPct && typeof bomOrPct === 'object' ? bomOrPct.processLossPercentage : bomOrPct;
  return { processLossMultiplier: processLossMultiplier(pct) };
}

function componentPerUnit(component, bomQuantity = 1, options = {}) {
  const applyDamage = options.applyDamage !== false;
  const loss = Number(options.processLossMultiplier);
  const processLossMultiplier = Number.isFinite(loss) && loss > 0 ? loss : 1;
  const bomQty = Math.max(Number(bomQuantity) || 1, 1e-9);
  const spec = damageSpec(component);
  const normalPerUnit = roundMfgQty((Number(component.quantity || 0) / bomQty) * processLossMultiplier);
  let damagePerUnit = 0;
  if (applyDamage) {
    // Fixed qty is entered per finished unit. Percent is of the normal qty per finished unit.
    if (spec.mode === 'qty') damagePerUnit = Number(spec.qty || 0);
    else if (spec.mode === 'percent') damagePerUnit = (Number(component.quantity || 0) / bomQty) * (spec.pct / 100);
  }
  damagePerUnit = roundMfgQty(damagePerUnit * processLossMultiplier);
  return {
    mode: spec.mode,
    normalPerUnit,
    damagePerUnit,
    totalPerUnit: roundMfgQty(normalPerUnit + damagePerUnit),
    unitOfMeasure: component.unitOfMeasure || component.unit || ''
  };
}

function componentRequirement(component, plannedQty, bomQuantity = 1, options = {}) {
  const per = componentPerUnit(component, bomQuantity, options);
  const planned = Number(plannedQty || 0);
  const normalQuantity = roundMfgQty(per.normalPerUnit * planned);
  const expectedDamageQuantity = roundMfgQty(per.damagePerUnit * planned);
  return {
    ...per,
    plannedQuantity: planned,
    normalQuantity,
    expectedDamageQuantity,
    totalQuantity: roundMfgQty(normalQuantity + expectedDamageQuantity)
  };
}

function requiredComponentQty(component, plannedQty, bomQuantity = 1) {
  return componentRequirement(component, plannedQty, bomQuantity).totalQuantity;
}

function reservationBreakdown(reservation = {}, component, plannedQty, bomQuantity = 1) {
  const required = Number(reservation.requiredQuantity || 0);
  let normal = Number(reservation.normalQuantity || 0);
  let damage = Number(reservation.expectedDamageQuantity || 0);
  if (normal <= 0 && damage <= 0 && required > 0) {
    if (component) {
      const computed = componentRequirement(component, plannedQty, bomQuantity);
      normal = computed.normalQuantity;
      damage = computed.expectedDamageQuantity;
    } else {
      normal = required;
      damage = 0;
    }
  }
  const actualNormal = Number(reservation.actualConsumedQuantity || 0);
  const actualDamage = Number(reservation.actualDamagedQuantity || 0);
  return {
    normalQuantity: roundMfgQty(normal),
    expectedDamageQuantity: roundMfgQty(damage),
    totalQuantity: roundMfgQty(normal + damage || required),
    actualConsumedQuantity: roundMfgQty(actualNormal),
    actualDamagedQuantity: roundMfgQty(actualDamage),
    actualNormalVariance: roundMfgQty(actualNormal - normal),
    actualDamageVariance: roundMfgQty(actualDamage - damage),
    usageRecorded: Boolean(reservation.usageRecorded)
  };
}

function assertActualUsage({ actualConsumedQuantity, actualDamagedQuantity, issuedQuantity, componentName }) {
  const consumed = assertNonNegativeQty(actualConsumedQuantity, `${componentName || 'Component'}: actual consumed quantity`);
  const damaged = assertNonNegativeQty(actualDamagedQuantity, `${componentName || 'Component'}: actual damaged quantity`);
  const issued = Number(issuedQuantity || 0);
  if (consumed + damaged - issued > 1e-6) {
    throw mfgError(
      `${componentName || 'Component'}: actual consumed (${consumed}) + actual damage (${damaged}) cannot exceed issued quantity (${issued})`
    );
  }
  return { consumed: roundMfgQty(consumed), damaged: roundMfgQty(damaged) };
}

function assertTransition(fromStatus, toStatus) {
  const from = canonicalStatus(fromStatus);
  const to = canonicalStatus(toStatus);
  if (from === to) return to;
  const allowed = ORDER_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    const err = new Error(`Cannot move a manufacturing order from ${from} to ${to}`);
    err.status = 400;
    throw err;
  }
  return to;
}

function parameterResult(expected, actual, tolerance) {
  const exp = String(expected ?? '').trim();
  const act = String(actual ?? '').trim();
  if (!exp || !act) return act ? 'Pass' : 'Pending';
  const expN = Number(exp);
  const actN = Number(act);
  const tolN = Number(tolerance);
  if (Number.isFinite(expN) && Number.isFinite(actN)) {
    const band = Number.isFinite(tolN) ? Math.abs(tolN) : 0;
    return Math.abs(actN - expN) <= band ? 'Pass' : 'Fail';
  }
  return exp.toLowerCase() === act.toLowerCase() ? 'Pass' : 'Fail';
}

function mapQualityParameters(list) {
  const items = Array.isArray(list) ? list : [];
  return items
    .map((item) => {
      const name = emptyToNull(item.parameterName || item.name);
      if (!name) return null;
      const expected = String(item.expectedValue ?? item.standard ?? '');
      const actual = String(item.actualValue ?? item.actual ?? '');
      const tolerance = item.tolerance == null || item.tolerance === '' ? null : String(item.tolerance);
      return {
        parameterName: name,
        expectedValue: expected,
        actualValue: actual,
        tolerance,
        unitOfMeasure: item.unitOfMeasure || item.unit || '',
        result: item.result || parameterResult(expected, actual, tolerance),
        notes: emptyToNull(item.notes)
      };
    })
    .filter(Boolean);
}

async function recordHistory(tx, { entityType, entityId, fromStatus, toStatus, reason, createdBy, companyId }) {
  if (!tx?.manufacturingStatusHistory) return null;
  return tx.manufacturingStatusHistory.create({
    data: {
      entityType,
      entityId,
      fromStatus: fromStatus || null,
      toStatus,
      reason: emptyToNull(reason),
      createdBy: createdBy || null,
      companyId
    }
  });
}

async function releaseRemainingReservations(tx, order, companyId, { cancelled } = {}) {
  for (const reservation of order.materialReservations || []) {
    const leftover = Number(reservation.reservedQuantity || 0);
    if (leftover > 0 && reservation.locationId) {
      await releaseComponent(tx, {
        companyId,
        productId: reservation.componentId,
        locationId: reservation.locationId,
        qty: leftover
      });
    }
    await tx.manufacturingMaterialReservation.update({
      where: { id: reservation.id },
      data: {
        reservedQuantity: 0,
        status: cancelled ? 'Cancelled' : 'Completed'
      }
    });
  }
}

async function companySettings(tx, companyId) {
  const row = await tx.manufacturingSetting.findUnique({ where: { companyId } }).catch(() => null);
  return row?.settings || {};
}

async function postStockOut(tx, {
  companyId,
  productId,
  locationId,
  qty,
  productName,
  allowNegative,
  reservedQty,
  createdBy,
  reference,
  reason,
  notes,
  unitCost,
  movementDate,
  skipMovement,
  skipAccounting,
  accountingReasonKey,
  fifo
}) {
  const amount = stockQty(qty);
  if (!amount || !locationId || !productId) return null;
  const reservedOut = reservedQty == null ? amount : Math.min(amount, stockQty(reservedQty));
  try {
    const cutover = await getFifoCutover(tx, companyId, { lock: true });
    const fifoRule = fifo || (reason === 'Production Issue (Material Issue)' && reference ? { kind: 'material', productionKey: reference } : null);
    if (cutover && (!fifoRule || skipMovement || skipAccounting)) {
      throw fifoError('This manufacturing operation has no FIFO accounting rule.');
    }
    const adj = await adjustLocationStock(tx, {
      companyId,
      productId,
      locationId,
      delta: -amount,
      reservedDelta: reservedOut ? -reservedOut : 0,
      checkAvailable: !allowNegative,
      productName,
      fifoAuthorized: Boolean(cutover),
      absorbLegacyStock: !cutover,
      allowNegative: !cutover && Boolean(allowNegative)
    });
    // Stock Ledger reads stock_movements — qty-only adjust is not enough for reporting.
    // Callers that already write a richer movement (e.g. textile winding) pass skipMovement.
    const cost = unitCost != null && Number.isFinite(Number(unitCost)) ? Number(unitCost) : null;
    let movement = null;
    if (!skipMovement) {
      movement = await recordStockMovement(tx, {
        productId,
        productName: productName || 'Item',
        type: 'stock_out',
        movementType: 'PRODUCTION_CONSUMPTION',
        quantity: amount,
        delta: -amount,
        enteredQuantity: amount,
        conversionFactor: 1,
        unitCost: cost,
        fifo: fifoRule,
        reason: reason || 'Production Issue',
        reference: reference || null,
        notes: notes || null,
        createdBy: createdBy || 'SYSTEM',
        companyId,
        locationId,
        movementDate: movementDate ? new Date(movementDate) : new Date()
      }, adj, cutover);
    }
    if (!cutover && !skipAccounting && movement && cost != null && cost > 0) {
      await postStockOutAccounting(tx, {
        reasonKey: accountingReasonKey || 'production_issue',
        companyId,
        userId: createdBy || 'SYSTEM',
        productName: productName || 'Item',
        quantity: amount,
        unitCost: cost,
        reference: reference || null,
        movementId: movement.id
      });
    }
    return { ...adj, quantity: amount, movementId: movement?.id || null, fifoPostingId: movement?.fifoPostingId || null };
  } catch (error) {
    error.status = error.statusCode || error.status || 400;
    throw error;
  }
}

async function postStockIn(tx, {
  companyId,
  productId,
  locationId,
  qty,
  productName,
  createdBy,
  reference,
  reason,
  notes,
  unitCost,
  movementDate,
  skipMovement,
  skipAccounting,
  accountingReasonKey,
  fifo
}) {
  const amount = stockQty(qty);
  if (!amount || !locationId || !productId) return null;
  try {
    const cutover = await getFifoCutover(tx, companyId, { lock: true });
    const fifoRule = fifo;
    if (cutover && (!fifoRule || skipMovement || skipAccounting)) {
      throw fifoError('This manufacturing operation has no FIFO accounting rule.');
    }
    const adj = await adjustLocationStock(tx, {
      companyId,
      productId,
      locationId,
      delta: amount,
      reservedDelta: 0,
      fifoAuthorized: Boolean(cutover),
      absorbLegacyStock: !cutover,
      productName
    });
    // Finished goods / by-product receipt must appear on Stock Ledger.
    const cost = unitCost != null && Number.isFinite(Number(unitCost)) ? Number(unitCost) : null;
    let movement = null;
    if (!skipMovement) {
      movement = await recordStockMovement(tx, {
        productId,
        productName: productName || 'Item',
        type: 'stock_in',
        movementType: 'PRODUCTION_RECEIPT',
        quantity: amount,
        delta: amount,
        enteredQuantity: amount,
        conversionFactor: 1,
        unitCost: cost,
        fifo: fifoRule,
        reason: reason || 'Production Receipt',
        reference: reference || null,
        notes: notes || null,
        createdBy: createdBy || 'SYSTEM',
        companyId,
        locationId,
        movementDate: movementDate ? new Date(movementDate) : new Date()
      }, adj, cutover);
    }
    if (!cutover && !skipAccounting && movement && cost != null && cost > 0) {
      await postStockInAccounting(tx, {
        reasonKey: accountingReasonKey || 'production_receipt',
        companyId,
        userId: createdBy || 'SYSTEM',
        productName: productName || 'Item',
        quantity: amount,
        unitCost: cost,
        reference: reference || null,
        movementId: movement.id
      });
    }
    return { ...adj, quantity: amount, movementId: movement?.id || null, fifoPostingId: movement?.fifoPostingId || null };
  } catch (error) {
    error.status = error.statusCode || error.status || 400;
    throw error;
  }
}

/**
 * Return previously issued components to source warehouses and mark issues Returned.
 */
async function reverseIssuedMaterials(tx, order, { companyId, userId, reason } = {}) {
  const issues = (order.materialIssues || []).filter(
    (iss) =>
      iss.inventoryPosted &&
      !['Returned', 'Cancelled'].includes(String(iss.status || '')) &&
      Number(iss.issuedQuantity || 0) > 0 &&
      iss.fromLocationId &&
      iss.componentId
  );
  const cutover = await getFifoCutover(tx, companyId, { lock: true });
  const usedSources = new Set();
  for (const iss of issues) {
    let fifo;
    if (cutover) {
      const originals = await tx.inventoryFifoPosting.findMany({
        where: {
          companyId,
          movement: { productId: iss.componentId, locationId: iss.fromLocationId, reference: order.orderNumber || order.id },
          input: { path: ['kind'], equals: 'material' },
        },
        orderBy: [{ postingDate: 'asc' }, { sequence: 'asc' }],
      });
      const original = originals.find((source) => !usedSources.has(source.id) && source.input.quantity === stockQty(iss.issuedQuantity));
      if (!original) throw fifoError('Original material issue layers could not be matched.');
      usedSources.add(original.id);
      fifo = { kind: 'restore', sourceId: original.id, productionKey: order.orderNumber || order.id };
    }
    const unitCost =
      iss.component?.costPrice != null && Number.isFinite(Number(iss.component.costPrice))
        ? Number(iss.component.costPrice)
        : undefined;
    await postStockIn(tx, {
      companyId,
      productId: iss.componentId,
      locationId: iss.fromLocationId,
      qty: iss.issuedQuantity,
      productName: iss.componentName,
      createdBy: userId,
      reference: order.orderNumber || order.id,
      reason: reason || 'Cancel Production Issue',
      notes: `Reversal of material issue ${iss.issueNumber || iss.id}`,
      unitCost,
      accountingReasonKey: 'production_issue_return',
      fifo
    });
    await tx.manufacturingMaterialIssue.update({
      where: { id: iss.id },
      data: {
        status: 'Returned',
        inventoryPosted: false,
        updatedBy: userId || undefined
      }
    });
  }
  if (cutover) {
    const productionKey = order.orderNumber || order.id;
    const originals = await tx.inventoryFifoPosting.findMany({
      where: {
        companyId,
        AND: [
          { input: { path: ['kind'], equals: 'conversion' } },
          { input: { path: ['productionKey'], equals: productionKey } },
        ],
      },
    });
    for (const original of originals) {
      await postFifoEvent(tx, cutover, {
        postingKey: `reverse-conversion:${original.id}`, postingDate: new Date(), userId,
        input: { kind: 'reverseConversion', sourceId: original.id, productionKey, reference: productionKey },
      });
    }
  }
  return issues.length;
}

/**
 * Reverse finished-goods receipt posted against a Work Order.
 */
async function reverseFinishedGoodsReceipt(tx, order, { companyId, userId } = {}) {
  const qty = Number(order.producedQuantity || 0);
  if (!order.inventoryPosted || qty <= 0) return 0;
  const locationId = order.finishedGoodsWarehouseId || order.locationId;
  if (!locationId || !order.productId) return 0;
  const cutover = await getFifoCutover(tx, companyId, { lock: true });
  if (cutover) {
    const originals = await tx.inventoryFifoPosting.findMany({
      where: {
        companyId, movement: { productId: order.productId, reference: order.orderNumber || order.id },
        input: { path: ['kind'], equals: 'finished' },
      },
      orderBy: [{ postingDate: 'asc' }, { sequence: 'asc' }],
    });
    if (stockQty(originals.reduce((sum, original) => sum + original.input.quantity, 0)) !== stockQty(qty)) {
      throw fifoError('Finished-goods cancellation requires the original FIFO receipts.');
    }
    for (const original of originals) {
      await postStockOut(tx, {
        companyId, productId: order.productId, productName: order.productName,
        locationId: original.input.locationId, qty: original.input.quantity, reservedQty: 0,
        createdBy: userId, reference: order.orderNumber || order.id, reason: 'Cancel Production Receipt',
        fifo: { kind: 'reverseReceipt', sourceId: original.id },
      });
    }
    return qty;
  }
  const receipts = await tx.stockMovement.findMany({
    where: {
      companyId, productId: order.productId, locationId,
      reference: order.orderNumber || order.id, status: 'Completed',
      movementType: 'PRODUCTION_RECEIPT', reason: 'Production Receipt',
    },
    select: { quantity: true, baseQuantity: true, totalValue: true },
  });
  const received = receipts.reduce((total, receipt) => total + (receipt.baseQuantity ?? receipt.quantity), 0);
  if (stockQty(received) !== stockQty(qty) || receipts.some((receipt) => receipt.totalValue == null)) {
    throw Object.assign(new Error('Cannot reverse finished goods without the original costed receipts.'), { statusCode: 409 });
  }
  const unitCost = receipts.reduce((total, receipt) => total + receipt.totalValue, 0) / qty;
  await postStockOut(tx, {
    companyId,
    productId: order.productId,
    locationId,
    qty,
    productName: order.productName || order.product?.name,
    allowNegative: false,
    reservedQty: 0,
    createdBy: userId,
    reference: order.orderNumber || order.id,
    reason: 'Cancel Production Receipt',
    notes: `Reversal of FG receipt for ${order.orderNumber || order.id}`,
    unitCost,
    accountingReasonKey: 'production_receipt_return'
  });
  return qty;
}

async function cancelChildJobCards(tx, order, userId) {
  await tx.manufacturingWorkOrder.updateMany({
    where: {
      productionOrderId: order.id,
      status: { not: 'Cancelled' }
    },
    data: {
      status: 'Cancelled',
      updatedBy: userId || undefined
    }
  });
}

async function reserveComponent(tx, { companyId, productId, locationId, qty }) {
  const amount = stockQty(qty);
  if (!amount || !locationId || !productId) return 0;
  try {
    await reserveLocationStock(tx, { companyId, productId, locationId, qty: amount });
    return amount;
  } catch (error) {
    error.status = error.statusCode || error.status || 400;
    throw error;
  }
}

async function releaseComponent(tx, { companyId, productId, locationId, qty }) {
  const amount = stockQty(qty);
  if (!amount || !locationId || !productId) return 0;
  await releaseLocationReservation(tx, { companyId, productId, locationId, qty: amount });
  return amount;
}

function operationCost(op, plannedQty) {
  const setup = Number(op.setupTime || 0);
  const run = Number(op.runTime || 0) * Number(plannedQty || 1);
  const hours = (setup + run) / 60;
  const workers = Number(op.laborRequirement || 1) || 1;
  const laborRate = Number(op.workCenter?.costPerHour || 0);
  const machineRate = Number(op.machine?.hourlyOperatingCost || 0);
  const labor = hours * laborRate * workers;
  const machine = hours * machineRate;
  const estimated = Number(op.estimatedCost || 0);
  return {
    hours,
    laborCost: labor || estimated,
    machineCost: machine,
    total: (labor || estimated) + machine
  };
}

function orderCostBreakdown(order) {
  const planned = Number(order.plannedQuantity || 1);
  const produced = Number(order.producedQuantity || 0) || planned;

  const unitCostByProduct = new Map();
  for (const r of order.materialReservations || []) {
    if (r.componentId) {
      unitCostByProduct.set(r.componentId, Number(r.component?.costPrice || 0));
    }
  }
  for (const c of order.bom?.components || []) {
    if (!c.componentId) continue;
    if (!unitCostByProduct.has(c.componentId)) {
      unitCostByProduct.set(
        c.componentId,
        Number(c.component?.costPrice || c.costPrice || 0)
      );
    }
  }
  for (const iss of order.materialIssues || []) {
    if (!iss.componentId || unitCostByProduct.has(iss.componentId)) continue;
    unitCostByProduct.set(iss.componentId, Number(iss.component?.costPrice || 0));
  }

  // Prefer actual issued qty × product cost price (MaterialIssue has no unitCost column).
  const issues = order.materialIssues?.length
    ? order.materialIssues
    : (order.materialReservations || []).flatMap((r) =>
        (r.materialIssues || []).map((iss) => ({
          ...iss,
          componentId: iss.componentId || r.componentId
        }))
      );

  let materialCost = issues.reduce((sum, iss) => {
    const qty = Number(iss.issuedQuantity || 0);
    if (qty <= 0) return sum;
    const unit = Number(unitCostByProduct.get(iss.componentId) || 0);
    return sum + qty * unit;
  }, 0);

  // Fallback: BOM estimated cost per FG unit, or BOM qty × component costPrice.
  if (!materialCost) {
    materialCost = (order.bom?.components || []).reduce((sum, c) => {
      const est = Number(c.estimatedCost || 0);
      if (est > 0) return sum + est * planned;
      const unit = Number(
        c.component?.costPrice || c.costPrice || unitCostByProduct.get(c.componentId) || 0
      );
      return sum + unit * Number(c.quantity || 0) * planned;
    }, 0);
  }

  const ops = order.routing?.operations || [];
  const laborCost = ops.reduce((sum, op) => sum + operationCost(op, planned).laborCost, 0);
  const machineCost = ops.reduce((sum, op) => sum + operationCost(op, planned).machineCost, 0);
  const woHours = (order.workOrders || []).reduce((sum, wo) => {
    if (!wo.startTime) return sum;
    const end = wo.endTime ? new Date(wo.endTime) : new Date();
    const mins = Math.max(0, (end - new Date(wo.startTime)) / 60000) + Number(wo.downtime || 0);
    return sum + mins / 60;
  }, 0);
  const actualMachine = (order.workOrders || []).reduce((sum, wo) => {
    const rate = Number(wo.machine?.hourlyOperatingCost || wo.workCenter?.costPerHour || 0);
    if (!wo.startTime) return sum;
    const end = wo.endTime ? new Date(wo.endTime) : new Date();
    const hours = Math.max(0, (end - new Date(wo.startTime)) / 3600000);
    return sum + hours * rate;
  }, 0);
  const overhead = laborCost * 0.1;
  const additional = (order.scraps || []).reduce((s, row) => s + Number(row.cost || 0), 0);
  const total = materialCost + laborCost + (actualMachine || machineCost) + overhead + additional;
  const unit = produced ? total / produced : total;
  return {
    materialCost,
    laborCost,
    machineCost: actualMachine || machineCost,
    overhead,
    additionalCost: additional,
    totalCost: total,
    unitCost: unit,
    plannedHours: ops.reduce((s, op) => s + operationCost(op, planned).hours, 0),
    actualHours: woHours,
    variance: 0
  };
}

async function productionReceiptCost(tx, companyId, order, quantity, allocationQuantity) {
  try {
    if (order?.id && tx.manufacturingProductionOrder) {
      const costing = require('../services/mfgCostingService');
      const preview = await costing.receiptPreview(tx, companyId, order.id, quantity);
      if (preview.snapshot.incomplete && preview.snapshot.warnings.some((warning) => /rate is missing/i.test(warning))) {
        const error = new Error(preview.snapshot.warnings.join(' '));
        error.status = 400;
        throw error;
      }
      if (preview.allocation.unitCost > 0 || preview.snapshot.actualCost > 0) {
        return {
          unitCost: preview.allocation.unitCost,
          costBasis: preview.allocation.rule,
          receiptCost: preview.allocation.amount,
          warnings: preview.snapshot.warnings
        };
      }
    }
  } catch (error) {
    if (error.status === 400) throw error;
  }

  const reference = order.orderNumber || order.id;
  const issues = await tx.stockMovement.findMany({
    where: {
      companyId, reference, status: 'Completed', movementType: 'PRODUCTION_CONSUMPTION',
      reason: 'Production Issue (Material Issue)',
    },
    select: { totalValue: true },
  });
  const issuedValue = issues.reduce((sum, issue) => sum + (issue.totalValue || 0), 0);
  if (issues.length && issues.every((issue) => issue.totalValue != null)) {
    return {
      unitCost: issuedValue / Math.max(quantity, allocationQuantity, 1),
      costBasis: 'recorded material issues',
    };
  }

  const bomQuantity = Number(order.bom?.quantity || 0);
  const bomCost = Number(order.bom?.totalEstimatedCost || 0);
  if (bomQuantity > 0 && bomCost > 0) {
    return { unitCost: bomCost / bomQuantity, costBasis: 'BOM estimate' };
  }

  const estimatedCost = Number(orderCostBreakdown(order).unitCost || 0);
  if (estimatedCost > 0) return { unitCost: estimatedCost, costBasis: 'production cost estimate' };
  return { unitCost: order.product?.costPrice ?? undefined, costBasis: 'item cost' };
}

module.exports = {
  productionReceiptCost,
  ORDER_TRANSITIONS,
  canonicalStatus,
  SOURCE_WAREHOUSE_REQUIRED,
  SOURCE_WAREHOUSE_STOCK_MISSING,
  resolveMaterialWarehouseId,
  stockQty,
  roundMfgQty,
  damageSpec,
  assertComponentDamage,
  normalizeDamageFields,
  processLossMultiplier,
  processLossOptions,
  componentPerUnit,
  componentRequirement,
  requiredComponentQty,
  reservationBreakdown,
  assertActualUsage,
  accountedOutput,
  isOperationReportComplete,
  resolveOperationReport,
  rollupOrderFromWorkOrders,
  materialsIssueComplete,
  allWorkOrdersComplete,
  shopFloorCompletionReady,
  fgReceiptCap,
  assertTransition,
  parameterResult,
  mapQualityParameters,
  recordHistory,
  companySettings,
  postStockOut,
  postStockIn,
  reverseIssuedMaterials,
  reverseFinishedGoodsReceipt,
  cancelChildJobCards,
  reserveComponent,
  releaseComponent,
  releaseRemainingReservations,
  operationCost,
  orderCostBreakdown
};
