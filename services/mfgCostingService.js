'use strict';

const prisma = require('../prisma/client');
const calc = require('./mfgCostingCalc');
const accounting = require('./mfgCostAccounting');

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function companySettings(tx, companyId) {
  const row = await tx.manufacturingSetting.findUnique({ where: { companyId } }).catch(() => null);
  return row?.settings || {};
}

async function loadOrderGraph(tx, companyId, orderId) {
  const order = await tx.manufacturingProductionOrder.findFirst({
    where: { id: orderId, companyId },
    include: {
      bom: { include: { components: { include: { component: true } } } },
      routing: { include: { operations: { include: { workCenter: true, machine: true } } } },
      workOrders: { include: { workCenter: true, machine: true, employee: true } },
      materialReservations: { include: { component: true, materialIssues: true } },
      materialIssues: true,
      scraps: true,
      byProducts: true,
      subcontractOrders: true,
      product: { select: { id: true, name: true, sku: true, costPrice: true, averageCost: true } }
    }
  });
  if (!order) throw httpError(404, 'Work Order not found');
  return order;
}

async function workstationTypeFor(tx, companyId, workCenter, workstationTypeId) {
  const id = workstationTypeId || workCenter?.workstationTypeId;
  if (!id) return null;
  return tx.manufacturingWorkstationType.findFirst({ where: { id: String(id), companyId } });
}

function scaleBom(bom, plannedQty) {
  const bomQty = Number(bom?.quantity || 1) || 1;
  return Number(plannedQty || 0) / bomQty;
}

async function plannedFromBom(tx, companyId, order, settings) {
  const bom = order.bom;
  if (!bom) {
    return {
      rawMaterialCost: 0,
      labourCost: 0,
      machineCost: 0,
      operatingCost: 0,
      overheadCost: 0,
      secondaryItemsCost: 0,
      totalEstimatedCost: 0,
      lines: [],
      warnings: ['Work Order has no BOM, so planned cost cannot be estimated'],
      incomplete: true
    };
  }
  const scale = scaleBom(bom, order.plannedQuantity);
  const components = [];
  for (const row of bom.components || []) {
    const product = row.component;
    const source = String(bom.rmCostAsPer || 'Valuation Rate');
    let rate = Number(row.rate || 0);
    let rateSource = 'BOM component rate';
    if (!(rate > 0)) {
      if (source === 'Last Purchase Rate') {
        rate = Number(product?.lastPurchasePrice || 0);
        rateSource = 'Last purchase rate';
      } else {
        rate = Number(product?.averageCost || product?.costPrice || 0);
        rateSource = product?.averageCost ? 'Valuation / average cost' : 'Item cost price';
      }
    }
    const qty = Number(row.quantity || 0) * scale;
    components.push({
      ...row,
      plannedQty: qty,
      rate,
      rateSource,
      componentName: row.componentName || product?.name
    });
  }

  const operations = Array.isArray(bom.operations) && bom.operations.length
    ? bom.operations
    : (order.routing?.operations || []).map((op) => ({
        operation: op.operationName,
        workstation: op.workCenterId,
        timeInMins: Number(op.setupTime || 0) + Number(op.runTime || 0) * Number(order.plannedQuantity || 1)
      }));

  const ratesByOperation = {};
  for (const op of operations) {
    const workCenter = op.workstation
      ? (await tx.manufacturingWorkCenter.findFirst({ where: { id: String(op.workstation), companyId } }))
        || (await tx.manufacturingWorkCenter.findFirst({ where: { name: String(op.workstation), companyId } }))
      : null;
    const type = await workstationTypeFor(tx, companyId, workCenter, op.workstationType);
    const labour = calc.resolveLabourRate({ workCenter, workstationType: type, settings });
    const machine = calc.resolveMachineRate({ workCenter, workstationType: type });
    ratesByOperation[op.operation] = {
      labourRate: labour.rate,
      labourRateSource: labour.source,
      machineRate: machine.rate,
      machineRateSource: machine.source,
      hourRate: machine.rate
    };
  }

  const plannedOps = operations.map((op) => ({
    ...op,
    timeInMins: Array.isArray(bom.operations) && bom.operations.length
      ? Number(op.timeInMins || 0) * (scale || 1)
      : Number(op.timeInMins || 0)
  }));

  return calc.plannedBomBreakdown({
    components,
    operations: plannedOps,
    secondaryItems: bom.secondaryItems,
    settings,
    ratesByOperation,
    plannedOverheadAmount: bom.plannedOverheadAmount
  });
}

async function jobCardActuals(tx, companyId, order, settings) {
  const lines = [];
  const warnings = [];
  let labour = 0;
  let machine = 0;
  let labourHours = 0;
  let machineHours = 0;
  for (const card of order.workOrders || []) {
    const type = await workstationTypeFor(tx, companyId, card.workCenter, card.workstationType);
    const cost = calc.jobCardCost(card, {
      employee: card.employee,
      workstationType: type,
      workCenter: card.workCenter,
      machine: card.machine,
      settings
    });
    if (tx.manufacturingWorkOrder.update) {
      await tx.manufacturingWorkOrder.update({
        where: { id: card.id },
        data: {
          labourCost: cost.labourCost,
          machineCost: cost.machineCost,
          costingSnapshot: cost
        }
      }).catch(() => null);
    }
    warnings.push(...cost.warnings);
    if (cost.cancelled) continue;
    labour += cost.labourCost;
    machine += cost.machineCost;
    labourHours += cost.hours;
    machineHours += cost.hours;
    lines.push({
      category: 'Labour',
      actual: cost.labourCost,
      quantity: cost.hours,
      rate: cost.labourRate,
      formula: cost.formulaLabour,
      rateSource: cost.labourRateSource,
      sourceDocument: card.workOrderNumber,
      sourcePath: `/manufacturing/manufacturing/job-card/${card.id}`,
      jobCardId: card.id,
      addedAt: card.updatedAt,
      addedBy: card.updatedBy || card.createdBy
    });
    lines.push({
      category: 'Machine',
      actual: cost.machineCost,
      quantity: cost.hours,
      rate: cost.machineRate,
      formula: cost.formulaMachine,
      rateSource: cost.machineRateSource,
      sourceDocument: card.workOrderNumber,
      sourcePath: `/manufacturing/manufacturing/job-card/${card.id}`,
      jobCardId: card.id
    });
  }
  return {
    labour: calc.money(labour),
    machine: calc.money(machine),
    labourHours: calc.money4(labourHours),
    machineHours: calc.money4(machineHours),
    lines,
    warnings
  };
}

async function additionalCosts(tx, companyId, orderId) {
  if (!tx.manufacturingProductionCostAllocation) return { total: 0, lines: [], byCategory: {} };
  const allocations = await tx.manufacturingProductionCostAllocation.findMany({
    where: { companyId, productionOrderId: orderId, cost: { status: 'Posted' } },
    include: { cost: true }
  });
  const lines = [];
  const byCategory = {};
  let total = 0;
  for (const row of allocations) {
    const amount = calc.money(row.amount);
    total += amount;
    const category = calc.categoryLabel(row.cost.category);
    byCategory[category] = calc.money((byCategory[category] || 0) + amount);
    const sourcePath = row.cost.linkedExpenseId
      ? `/accounting/expenses/${row.cost.linkedExpenseId}`
      : row.cost.linkedPurchaseInvoiceId
        ? `/purchase/invoices/${row.cost.linkedPurchaseInvoiceId}`
        : '';
    lines.push({
      category,
      actual: amount,
      quantity: 1,
      rate: amount,
      formula: row.cost.treatment === 'allocated'
        ? `${row.cost.amount} × ${row.percent}% (${row.cost.allocationBasis})`
        : 'Direct amount',
      rateSource: row.cost.sourceType === 'manual' ? 'Manual production cost' : 'Linked expense / invoice',
      sourceDocument: row.cost.referenceNumber || row.cost.description || row.cost.id,
      sourcePath,
      costId: row.cost.id,
      addedAt: row.cost.postedAt || row.cost.createdAt,
      addedBy: row.cost.postedBy || row.cost.createdBy
    });
  }
  return { total: calc.money(total), lines, byCategory };
}

function scrapCredit(order) {
  let credit = 0;
  const lines = [];
  for (const row of order.scraps || []) {
    if (!row.recoverable) continue;
    const amount = calc.money(row.cost);
    credit += amount;
    lines.push({
      category: 'Scrap / by-product credit',
      actual: -amount,
      quantity: Number(row.quantity || 0),
      rate: Number(row.quantity) ? calc.money4(amount / Number(row.quantity)) : 0,
      formula: 'Recoverable scrap value credited',
      rateSource: 'Scrap record',
      sourceDocument: row.scrapNumber,
      sourcePath: ''
    });
  }
  for (const row of order.byProducts || []) {
    const amount = calc.money(row.costAllocation);
    if (!amount) continue;
    credit += amount;
    lines.push({
      category: 'Scrap / by-product credit',
      actual: -amount,
      quantity: Number(row.quantity || 0),
      rate: Number(row.quantity) ? calc.money4(amount / Number(row.quantity)) : 0,
      formula: 'By-product allocated value credited',
      rateSource: 'By-product record',
      sourceDocument: row.productName,
      sourcePath: ''
    });
  }
  return { credit: calc.money(credit), lines };
}

function subcontractCost(order, additional) {
  const linked = additional.lines.some((line) => /subcontract/i.test(line.category));
  let total = 0;
  const lines = [];
  for (const row of order.subcontractOrders || []) {
    if (String(row.status) === 'Cancelled') continue;
    const amount = calc.money(row.totalCost);
    if (linked) continue;
    total += amount;
    lines.push({
      category: 'Subcontracting',
      actual: amount,
      quantity: Number(row.quantity || 0),
      rate: Number(row.unitCost || 0),
      formula: `${row.quantity} × ${row.unitCost}`,
      rateSource: 'Subcontract order',
      sourceDocument: row.orderNumber,
      sourcePath: ''
    });
  }
  return { total: calc.money(total), lines };
}

async function buildWorkOrderCosting(tx, companyId, orderId, { persist = true } = {}) {
  const db = tx || prisma;
  const order = await loadOrderGraph(db, companyId, orderId);
  const settings = await companySettings(db, companyId);
  const planned = await plannedFromBom(db, companyId, order, settings);
  const movements = await db.stockMovement.findMany({
    where: {
      companyId,
      reference: order.orderNumber || order.id,
      status: 'Completed',
      movementType: 'PRODUCTION_CONSUMPTION'
    }
  });
  const products = new Map();
  for (const reservation of order.materialReservations || []) {
    if (reservation.component) products.set(reservation.componentId, reservation.component);
  }
  const materials = calc.consumedMaterialCost({
    reservations: order.materialReservations,
    issues: order.materialIssues,
    movements,
    products
  });
  const jobs = await jobCardActuals(db, companyId, order, settings);
  const additional = await additionalCosts(db, companyId, order.id);
  const scrap = scrapCredit(order);
  const subcontract = subcontractCost(order, additional);
  const overheadInfo = calc.plannedOverhead({
    labour: jobs.labour,
    machine: jobs.machine,
    labourHours: jobs.labourHours,
    settings
  });
  const includesUtilities = (order.workOrders || []).some((card) =>
    calc.machineRateIncludesUtilities(null, settings)
  );
  const overhead = includesUtilities && settings.overheadIncludesUtilities
    ? 0
    : overheadInfo.amount;

  const actualTotal = calc.money(
    materials.total + jobs.labour + jobs.machine + overhead + additional.total + subcontract.total - scrap.credit
  );
  const goodQty = Number(order.producedQuantity || 0);
  const unitCost = goodQty > 0 ? calc.money4(actualTotal / goodQty) : (Number(order.plannedQuantity) ? calc.money4(actualTotal / Number(order.plannedQuantity)) : 0);
  const warnings = [...planned.warnings, ...materials.warnings, ...jobs.warnings];
  if (settings.overheadBasis && settings.overheadBasis !== 'none' && !(Number(settings.overheadRate) > 0)) {
    warnings.push('Overhead basis is set but the overhead rate is missing');
  }

  const plannedLines = planned.lines.map((line) => ({ ...line, actual: 0, variance: calc.money(0 - Number(line.planned || 0)) }));
  const actualLines = [
    ...materials.lines,
    ...jobs.lines,
    ...(overhead
      ? [{
          category: 'Factory overhead',
          actual: overhead,
          quantity: overheadInfo.quantity,
          rate: overheadInfo.rate,
          formula: overheadInfo.formula,
          rateSource: overheadInfo.source,
          sourceDocument: 'Manufacturing Settings',
          sourcePath: '/manufacturing/manufacturing/manufacturing-settings'
        }]
      : []),
    ...subcontract.lines,
    ...additional.lines,
    ...scrap.lines
  ];

  const categories = [
    'Raw material',
    'Labour',
    'Machine',
    'Factory overhead',
    'Subcontracting',
    'Consumables',
    'Electricity',
    'Factory rent allocation',
    'Supervisor wages',
    'Repair / maintenance',
    'Quality / testing',
    'Freight within production',
    'Custom production cost',
    'Scrap / by-product credit'
  ];
  const breakdown = categories.map((category) => {
    const plannedAmount = calc.money(plannedLines.filter((line) => line.category === category).reduce((s, line) => s + Number(line.planned || 0), 0));
    const actualAmount = calc.money(actualLines.filter((line) => line.category === category).reduce((s, line) => s + Number(line.actual || 0), 0));
    const sample = actualLines.find((line) => line.category === category) || plannedLines.find((line) => line.category === category) || {};
    return {
      category,
      planned: plannedAmount,
      actual: actualAmount,
      variance: calc.money(actualAmount - plannedAmount),
      quantity: sample.quantity || 0,
      rate: sample.rate || 0,
      formula: sample.formula || '',
      rateSource: sample.rateSource || '',
      sourceDocument: sample.sourceDocument || '',
      sourcePath: sample.sourcePath || ''
    };
  }).filter((row) => row.planned || row.actual);

  const snapshot = {
    plannedCost: planned.totalEstimatedCost,
    actualCost: actualTotal,
    variance: calc.money(actualTotal - planned.totalEstimatedCost),
    materialCost: materials.total,
    labourCost: jobs.labour,
    machineCost: jobs.machine,
    overhead,
    additionalCost: additional.total,
    subcontractingCost: subcontract.total,
    scrapCredit: scrap.credit,
    goodQuantity: goodQty,
    unitCost,
    plannedUnitCost: Number(order.plannedQuantity) ? calc.money4(planned.totalEstimatedCost / Number(order.plannedQuantity)) : 0,
    incomplete: warnings.length > 0,
    warnings,
    allocationRule: 'Partial FG receipt takes remaining unallocated production cost × receipt qty / remaining good qty. The last receipt takes the remainder so WIP clears.',
    breakdown,
    lines: actualLines,
    plannedLines: planned.lines,
    labourHours: jobs.labourHours,
    machineHours: jobs.machineHours
  };

  if (persist && db.manufacturingProductionOrder.update) {
    await db.manufacturingProductionOrder.update({
      where: { id: order.id },
      data: {
        plannedCost: snapshot.plannedCost,
        actualCost: snapshot.actualCost,
        unitCost: snapshot.unitCost,
        costingSnapshot: snapshot
      }
    }).catch(() => null);
  }

  return { order, snapshot, settings };
}

async function postedAmount(tx, companyId, productionOrderId, kind) {
  if (!tx.manufacturingCostPosting) return 0;
  const rows = await tx.manufacturingCostPosting.findMany({
    where: { companyId, productionOrderId, kind, status: 'Posted', sourceType: { not: 'production-cost' } }
  });
  return rows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
}

async function absorbKind(tx, { companyId, userId, order, kind, amount, sourceType }) {
  const current = calc.money(amount);
  const already = calc.money(await postedAmount(tx, companyId, order.id, kind));
  const delta = calc.money(current - already);
  if (delta > 0) {
    await accounting.postAbsorption(tx, {
      companyId,
      userId,
      productionOrderId: order.id,
      productionKey: order.orderNumber || order.id,
      amount: delta,
      kind,
      sourceType,
      sourceId: order.id,
      postingKey: `${kind}:${order.id}:${current}`,
      description: `${kind} absorbed into WIP for ${order.orderNumber || order.id}`
    });
  } else if (delta < 0 && tx.manufacturingCostPosting) {
    const rows = await tx.manufacturingCostPosting.findMany({
      where: { companyId, productionOrderId: order.id, kind, status: 'Posted', sourceType: { not: 'production-cost' } }
    });
    for (const row of rows) {
      await accounting.reverseAbsorption(tx, {
        companyId,
        userId,
        postingKey: row.postingKey,
        description: `Adjusted ${kind} after quantity or time correction`
      });
    }
    if (current > 0) {
      await accounting.postAbsorption(tx, {
        companyId,
        userId,
        productionOrderId: order.id,
        productionKey: order.orderNumber || order.id,
        amount: current,
        kind,
        sourceType,
        sourceId: order.id,
        postingKey: `${kind}:${order.id}:${current}:repost`,
        description: `${kind} reabsorbed into WIP for ${order.orderNumber || order.id}`
      });
    }
  }
}

async function absorbCurrentCosts(tx, companyId, userId, orderId) {
  const { order, snapshot } = await buildWorkOrderCosting(tx, companyId, orderId, { persist: true });
  if (['Draft', 'Planned', 'Cancelled'].includes(order.status)) return snapshot;
  await absorbKind(tx, { companyId, userId, order, kind: 'labour', amount: snapshot.labourCost, sourceType: 'job-card' });
  await absorbKind(tx, { companyId, userId, order, kind: 'machine', amount: snapshot.machineCost, sourceType: 'job-card' });
  await absorbKind(tx, { companyId, userId, order, kind: 'overhead', amount: snapshot.overhead, sourceType: 'overhead' });
  await absorbKind(tx, { companyId, userId, order, kind: 'subcontract', amount: snapshot.subcontractingCost, sourceType: 'subcontract' });
  return snapshot;
}

async function receiptPreview(tx, companyId, orderId, receiptQty) {
  const { order, snapshot } = await buildWorkOrderCosting(tx, companyId, orderId, { persist: false });
  const already = Number(order.producedQuantity || 0);
  const planned = Number(order.plannedQuantity || 0);
  const remaining = Math.max(planned - already, Number(receiptQty || 0));
  const completing = already + Number(receiptQty || 0) >= planned;
  const allocation = calc.receiptAllocation({
    totalActualCost: snapshot.actualCost,
    alreadyCapitalized: Number(order.fgCapitalizedValue || 0),
    receiptQty,
    remainingGoodQty: remaining,
    completing
  });
  return { snapshot, allocation, order };
}

async function capitalizeReceipt(tx, companyId, orderId, receiptQty, completing) {
  const preview = await receiptPreview(tx, companyId, orderId, receiptQty);
  const nextCapitalized = calc.money(Number(preview.order.fgCapitalizedValue || 0) + preview.allocation.amount);
  await tx.manufacturingProductionOrder.update({
    where: { id: orderId },
    data: { fgCapitalizedValue: completing ? preview.snapshot.actualCost : nextCapitalized }
  }).catch(() => null);
  return preview;
}

async function reverseCapitalization(tx, orderId) {
  await tx.manufacturingProductionOrder.update({
    where: { id: orderId },
    data: { fgCapitalizedValue: 0 }
  }).catch(() => null);
}

async function trueUpReceivedGoods(tx, companyId, userId, orderId) {
  const { order, snapshot } = await buildWorkOrderCosting(tx, companyId, orderId, { persist: true });
  if (!order.inventoryPosted || !(Number(order.producedQuantity) > 0)) return snapshot;
  const delta = calc.money(snapshot.actualCost - Number(order.fgCapitalizedValue || 0));
  if (!delta) return snapshot;
  await accounting.trueUpFinishedGoods(tx, {
    companyId,
    userId,
    productionOrderId: order.id,
    productionKey: order.orderNumber || order.id,
    delta
  });
  await tx.manufacturingProductionOrder.update({
    where: { id: order.id },
    data: { fgCapitalizedValue: snapshot.actualCost, unitCost: snapshot.unitCost }
  }).catch(() => null);
  return snapshot;
}

module.exports = {
  buildWorkOrderCosting,
  absorbCurrentCosts,
  receiptPreview,
  capitalizeReceipt,
  reverseCapitalization,
  trueUpReceivedGoods,
  companySettings,
  loadOrderGraph
};
