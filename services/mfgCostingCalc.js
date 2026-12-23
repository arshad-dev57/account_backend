'use strict';

/**
 * Pure manufacturing costing helpers.
 * BOM figures are estimates. Actual cost uses consumed valuation, completed
 * Job Card time, posted production costs and recoverable scrap credits.
 */

const INELIGIBLE_EXPENSE = /admin|marketing|selling|sales|advertis/i;
const PRODUCTION_CATEGORIES = [
  'electricity',
  'factory_rent',
  'supervisor_wages',
  'consumables',
  'repair_maintenance',
  'subcontracting',
  'quality_testing',
  'freight_production',
  'custom'
];

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function money4(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function parseTime(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function intervalKey(log) {
  return [
    String(log.employee || log.employeeId || ''),
    String(log.fromTime || ''),
    String(log.toTime || ''),
    String(log.kind || log.timeType || '')
  ].join('|');
}

function logMinutes(log) {
  const stated = num(log.timeInMins);
  const from = parseTime(log.fromTime);
  const to = parseTime(log.toTime);
  if (from && to && to > from) return (to.getTime() - from.getTime()) / 60000;
  return stated > 0 ? stated : 0;
}

/**
 * Merge overlapping intervals so the same clock time is counted once.
 * Identical copied logs are dropped before merge.
 */
function uniqueWorkMinutes(logs) {
  const seen = new Set();
  const intervals = [];
  for (const log of Array.isArray(logs) ? logs : []) {
    const key = intervalKey(log);
    if (seen.has(key)) continue;
    seen.add(key);
    const from = parseTime(log.fromTime);
    const to = parseTime(log.toTime);
    const mins = logMinutes(log);
    if (from && to && to > from) {
      intervals.push({ start: from.getTime(), end: to.getTime(), kind: String(log.kind || log.timeType || 'run') });
    } else if (mins > 0) {
      intervals.push({ start: null, end: null, mins, kind: String(log.kind || log.timeType || 'run') });
    }
  }

  const timed = intervals.filter((row) => row.start != null).sort((a, b) => a.start - b.start);
  const merged = [];
  for (const row of timed) {
    const last = merged[merged.length - 1];
    if (last && row.start <= last.end) last.end = Math.max(last.end, row.end);
    else merged.push({ ...row });
  }
  const timedMins = merged.reduce((sum, row) => sum + (row.end - row.start) / 60000, 0);
  const looseMins = intervals.filter((row) => row.start == null).reduce((sum, row) => sum + row.mins, 0);

  const byKind = { setup: 0, run: 0, idle: 0, overtime: 0 };
  for (const log of Array.isArray(logs) ? logs : []) {
    const kind = String(log.kind || log.timeType || 'run').toLowerCase();
    if (byKind[kind] != null) byKind[kind] += logMinutes(log);
  }

  return {
    minutes: money4(timedMins + looseMins),
    setupMins: money4(byKind.setup),
    runMins: money4(byKind.run || timedMins + looseMins),
    idleMins: money4(byKind.idle),
    overtimeMins: money4(byKind.overtime),
    usedLogs: seen.size > 0
  };
}

function jobCardMinutes(jobCard) {
  const logs = uniqueWorkMinutes(jobCard?.timeLogs);
  if (logs.usedLogs && logs.minutes > 0) return logs;
  const total = num(jobCard?.totalTimeInMins);
  if (total > 0) {
    return { ...logs, minutes: money4(total), runMins: money4(total), usedLogs: false };
  }
  const start = parseTime(jobCard?.startTime);
  const end = parseTime(jobCard?.endTime);
  if (start && end && end > start) {
    const minutes = Math.max(0, (end.getTime() - start.getTime()) / 60000 - num(jobCard?.downtime));
    return { ...logs, minutes: money4(minutes), runMins: money4(minutes), usedLogs: false };
  }
  return logs;
}

function resolveLabourRate({ jobCard, employee, workCenter, workstationType, settings }) {
  if (num(jobCard?.hourRate) > 0) {
    return { rate: money4(jobCard.hourRate), source: 'Job Card hour rate', missing: false };
  }
  if (num(workCenter?.labourHourRate) > 0) {
    return { rate: money4(workCenter.labourHourRate), source: 'Workstation labour hour rate', missing: false };
  }
  if (num(workstationType?.hourRateLabour) > 0) {
    return { rate: money4(workstationType.hourRateLabour), source: 'Workstation Type labour rate', missing: false };
  }
  if (num(settings?.defaultLabourHourRate) > 0) {
    return { rate: money4(settings.defaultLabourHourRate), source: 'Manufacturing Settings labour rate', missing: false };
  }
  if (num(employee?.salary) > 0) {
    const hours = num(settings?.monthlyLabourHours) || 208;
    return {
      rate: money4(num(employee.salary) / hours),
      source: `Employee monthly salary / ${hours} hours`,
      missing: false
    };
  }
  return { rate: 0, source: 'Labour rate missing', missing: true };
}

function resolveMachineRate({ machine, workCenter, workstationType }) {
  if (num(machine?.hourlyOperatingCost) > 0) {
    return { rate: money4(machine.hourlyOperatingCost), source: 'Machine hourly operating cost', missing: false };
  }
  if (num(workCenter?.costPerHour) > 0) {
    return { rate: money4(workCenter.costPerHour), source: 'Workstation cost per hour', missing: false };
  }
  const typeMachine =
    num(workstationType?.hourRate) - num(workstationType?.hourRateLabour);
  if (typeMachine > 0) {
    return { rate: money4(typeMachine), source: 'Workstation Type machine rate', missing: false };
  }
  if (num(workstationType?.hourRate) > 0 && !(num(workstationType?.hourRateLabour) > 0)) {
    return { rate: money4(workstationType.hourRate), source: 'Workstation Type hour rate', missing: false };
  }
  return { rate: 0, source: 'Machine rate missing', missing: true };
}

function machineRateIncludesUtilities(workstationType, settings) {
  if (settings && settings.machineRateIncludesUtilities === false) return false;
  const extras =
    num(workstationType?.hourRateElectricity) +
    num(workstationType?.hourRateConsumable) +
    num(workstationType?.hourRateRent);
  return extras > 0 || settings?.machineRateIncludesUtilities !== false;
}

function jobCardCost(jobCard, rates) {
  const cancelled = String(jobCard?.status || '') === 'Cancelled';
  const time = jobCardMinutes(jobCard);
  const hours = money4(time.minutes / 60);
  const labour = resolveLabourRate({
    jobCard,
    employee: rates.employee,
    workCenter: rates.workCenter,
    workstationType: rates.workstationType,
    settings: rates.settings
  });
  const machine = resolveMachineRate({
    machine: rates.machine,
    workCenter: rates.workCenter,
    workstationType: rates.workstationType
  });
  const warnings = [];
  if (!cancelled && hours > 0 && labour.missing) {
    warnings.push(`${jobCard.workOrderNumber || 'Job Card'}: labour rate is missing`);
  }
  if (!cancelled && hours > 0 && machine.missing && (jobCard.machineId || jobCard.workCenterId)) {
    warnings.push(`${jobCard.workOrderNumber || 'Job Card'}: machine/workstation rate is missing`);
  }
  const labourCost = cancelled ? 0 : money(hours * labour.rate);
  const machineCost = cancelled ? 0 : money(hours * machine.rate);
  return {
    cancelled,
    hours,
    minutes: time.minutes,
    setupMins: time.setupMins,
    runMins: time.runMins,
    idleMins: time.idleMins,
    overtimeMins: time.overtimeMins,
    labourRate: labour.rate,
    labourRateSource: labour.source,
    machineRate: machine.rate,
    machineRateSource: machine.source,
    labourCost,
    machineCost,
    total: money(labourCost + machineCost),
    formulaLabour: `${hours} h × ${labour.rate}`,
    formulaMachine: `${hours} h × ${machine.rate}`,
    warnings,
    completedQuantity: num(jobCard?.completedQuantity),
    rejectedQuantity: num(jobCard?.rejectedQuantity),
    scrapQuantity: num(jobCard?.scrapQuantity),
    reworkQuantity: num(jobCard?.reworkQuantity)
  };
}

function plannedBomBreakdown({
  components,
  operations,
  secondaryItems,
  settings,
  ratesByOperation,
  bomAmount,
  plannedOverheadAmount
}) {
  const lines = [];
  const warnings = [];
  let material = 0;
  let labour = 0;
  let machine = 0;
  for (const row of components || []) {
    const qty = num(row.plannedQty ?? row.quantity);
    const rate = num(row.rate);
    const amount = money(qty * rate);
    material += amount;
    if (!(rate > 0) && qty > 0) warnings.push(`${row.componentName || 'Material'}: valuation rate is missing`);
    lines.push({
      category: 'Raw material',
      planned: amount,
      quantity: qty,
      rate,
      formula: `${qty} × ${rate}`,
      rateSource: row.rateSource || 'BOM material rate',
      sourceDocument: row.componentName || row.componentId || '',
      sourcePath: row.componentId ? `/warehouse/products/${row.componentId}` : ''
    });
  }
  for (const op of operations || []) {
    const hours = money4(num(op.timeInMins) / 60);
    const rates = ratesByOperation?.[op.operation] || op;
    const labourRate = num(rates.labourRate ?? rates.hourRateLabour);
    const machineRate = num(rates.machineRate ?? rates.hourRate);
    const labourAmount = money(hours * labourRate);
    const machineAmount = money(hours * machineRate);
    labour += labourAmount;
    machine += machineAmount;
    if (hours > 0 && !(labourRate > 0)) warnings.push(`${op.operation || 'Operation'}: planned labour rate is missing`);
    if (hours > 0 && !(machineRate > 0) && (op.workstation || op.workstationType)) {
      warnings.push(`${op.operation || 'Operation'}: planned machine rate is missing`);
    }
    lines.push({
      category: 'Labour',
      planned: labourAmount,
      quantity: hours,
      rate: labourRate,
      formula: `${hours} h × ${labourRate}`,
      rateSource: rates.labourRateSource || 'Workstation Type labour rate',
      sourceDocument: op.operation || 'Operation',
      sourcePath: ''
    });
    lines.push({
      category: 'Machine',
      planned: machineAmount,
      quantity: hours,
      rate: machineRate,
      formula: `${hours} h × ${machineRate}`,
      rateSource: rates.machineRateSource || 'Workstation / machine rate',
      sourceDocument: op.operation || 'Operation',
      sourcePath: ''
    });
  }

  const overhead = plannedOverhead({
    labour,
    machine,
    labourHours: (operations || []).reduce((s, op) => s + num(op.timeInMins) / 60, 0),
    settings,
    bomAmount: bomAmount ?? plannedOverheadAmount
  });
  if (overhead.amount) {
    lines.push({
      category: 'Factory overhead',
      planned: overhead.amount,
      quantity: overhead.quantity,
      rate: overhead.rate,
      formula: overhead.formula,
      rateSource: overhead.source,
      sourceDocument: 'Manufacturing Settings',
      sourcePath: '/manufacturing/manufacturing/manufacturing-settings'
    });
  }

  let secondary = 0;
  for (const row of secondaryItems || []) {
    const amount = money(num(row.qty ?? row.quantity) * num(row.rate));
    secondary += amount;
  }
  if (secondary) {
    lines.push({
      category: 'Scrap / by-product credit',
      planned: -secondary,
      quantity: 0,
      rate: 0,
      formula: 'Secondary item qty × rate, credited',
      rateSource: 'BOM secondary items',
      sourceDocument: 'BOM',
      sourcePath: ''
    });
  }

  const total = money(Math.max(0, material + labour + machine + overhead.amount - secondary));
  return {
    rawMaterialCost: money(material),
    labourCost: money(labour),
    machineCost: money(machine),
    operatingCost: money(labour + machine),
    overheadCost: money(overhead.amount),
    secondaryItemsCost: money(secondary),
    totalEstimatedCost: total,
    lines,
    warnings,
    incomplete: warnings.length > 0
  };
}

function plannedOverhead({ labour, machine, labourHours, settings, bomAmount }) {
  if (num(bomAmount) > 0) {
    return {
      amount: money(bomAmount),
      quantity: 1,
      rate: money(bomAmount),
      formula: `${money(bomAmount)} BOM planned overhead`,
      source: 'BOM planned factory overhead'
    };
  }
  const basis = String(settings?.overheadBasis || 'none');
  const rate = num(settings?.overheadRate);
  if (basis === 'labour_cost_percent' && rate > 0) {
    return {
      amount: money(labour * (rate / 100)),
      quantity: labour,
      rate,
      formula: `${labour} × ${rate}%`,
      source: 'Manufacturing Settings overhead % of labour'
    };
  }
  if (basis === 'labour_hours' && rate > 0) {
    return {
      amount: money(labourHours * rate),
      quantity: money4(labourHours),
      rate,
      formula: `${money4(labourHours)} h × ${rate}`,
      source: 'Manufacturing Settings overhead per labour hour'
    };
  }
  if (basis === 'machine_cost_percent' && rate > 0) {
    return {
      amount: money(machine * (rate / 100)),
      quantity: machine,
      rate,
      formula: `${machine} × ${rate}%`,
      source: 'Manufacturing Settings overhead % of machine'
    };
  }
  return { amount: 0, quantity: 0, rate: 0, formula: 'Overhead not configured', source: 'Manufacturing Settings' };
}

function consumedMaterialCost({ reservations, issues, movements, products }) {
  const lines = [];
  const warnings = [];
  let total = 0;
  const movementByComponent = new Map();
  for (const movement of movements || []) {
    const id = movement.productId;
    const current = movementByComponent.get(id) || { qty: 0, value: 0 };
    current.qty += Math.abs(num(movement.quantity || movement.baseQuantity));
    current.value += num(movement.totalValue);
    movementByComponent.set(id, current);
  }

  const reservationByComponent = new Map((reservations || []).map((row) => [row.componentId, row]));
  const issuedByComponent = new Map();
  for (const issue of issues || []) {
    if (['Returned', 'Cancelled'].includes(String(issue.status || ''))) continue;
    issuedByComponent.set(issue.componentId, num(issuedByComponent.get(issue.componentId)) + num(issue.issuedQuantity));
  }

  const componentIds = new Set([
    ...reservationByComponent.keys(),
    ...issuedByComponent.keys(),
    ...movementByComponent.keys()
  ]);

  for (const componentId of componentIds) {
    const reservation = reservationByComponent.get(componentId);
    const issued = num(issuedByComponent.get(componentId));
    const usageRecorded = Boolean(reservation?.usageRecorded);
    const consumed = usageRecorded
      ? num(reservation.actualConsumedQuantity) + num(reservation.actualDamagedQuantity)
      : issued;
    const movement = movementByComponent.get(componentId);
    const product = products?.get?.(componentId) || reservation?.component;
    let rate = 0;
    let rateSource = 'Valuation rate missing';
    if (movement && movement.qty > 0 && movement.value > 0) {
      rate = money4(movement.value / movement.qty);
      rateSource = 'Stock ledger issue valuation';
    } else if (num(product?.averageCost) > 0) {
      rate = money4(product.averageCost);
      rateSource = 'Item average cost';
    } else if (num(product?.costPrice) > 0) {
      rate = money4(product.costPrice);
      rateSource = 'Item cost price';
    }
    if (consumed > 0 && !(rate > 0)) {
      warnings.push(`${reservation?.componentName || product?.name || componentId}: stock valuation rate is missing`);
    }
    const amount = money(consumed * rate);
    total += amount;
    lines.push({
      category: 'Raw material',
      actual: amount,
      quantity: consumed,
      issuedQuantity: issued,
      transferredQuantity: issued,
      consumedQuantity: consumed,
      usageRecorded,
      rate,
      formula: usageRecorded
        ? `Net consumed ${consumed} × ${rate}`
        : `Issued ${issued} × ${rate} (usage not recorded yet)`,
      rateSource,
      sourceDocument: reservation?.componentName || product?.name || componentId,
      sourcePath: ''
    });
  }

  return { total: money(total), lines, warnings };
}

function allocateAdditionalCost({ amount, basis, targets, manualPercents }) {
  const totalAmount = money(amount);
  if (!(totalAmount > 0)) {
    const error = new Error('Production cost amount must be greater than zero');
    error.status = 400;
    throw error;
  }
  if (!Array.isArray(targets) || !targets.length) {
    const error = new Error('Select at least one Work Order');
    error.status = 400;
    throw error;
  }
  if (basis === 'manual') {
    const percents = targets.map((row) => num(manualPercents?.[row.id] ?? row.percent));
    const sum = percents.reduce((s, n) => s + n, 0);
    if (Math.abs(sum - 100) > 0.01) {
      const error = new Error('Manual allocation percentages must total 100');
      error.status = 400;
      throw error;
    }
    return targets.map((row, index) => ({
      productionOrderId: row.id,
      basisValue: percents[index],
      percent: percents[index],
      amount: money(totalAmount * (percents[index] / 100))
    }));
  }

  const weights = targets.map((row) => {
    if (basis === 'labour_hours') return num(row.labourHours);
    if (basis === 'machine_hours') return num(row.machineHours);
    return num(row.quantity);
  });
  const weightSum = weights.reduce((s, n) => s + n, 0);
  if (!(weightSum > 0)) {
    const error = new Error(`Allocation basis "${basis}" has no quantity or hours on the selected Work Orders`);
    error.status = 400;
    throw error;
  }
  const rows = targets.map((row, index) => ({
    productionOrderId: row.id,
    basisValue: weights[index],
    percent: money((weights[index] / weightSum) * 100),
    amount: money(totalAmount * (weights[index] / weightSum))
  }));
  const allocated = rows.reduce((s, row) => s + row.amount, 0);
  const drift = money(totalAmount - allocated);
  if (rows.length) rows[rows.length - 1].amount = money(rows[rows.length - 1].amount + drift);
  return rows;
}

function receiptAllocation({ totalActualCost, alreadyCapitalized, receiptQty, remainingGoodQty, completing }) {
  const pool = money(totalActualCost);
  const capitalized = money(alreadyCapitalized);
  const unallocated = money(Math.max(0, pool - capitalized));
  const qty = num(receiptQty);
  if (!(qty > 0)) return { amount: 0, unitCost: 0, rule: 'No receipt quantity' };
  if (completing || remainingGoodQty <= qty) {
    return {
      amount: unallocated,
      unitCost: money4(unallocated / qty),
      rule: 'Final receipt takes the remaining unallocated production cost'
    };
  }
  const shareBase = Math.max(num(remainingGoodQty), qty);
  const amount = money(unallocated * (qty / shareBase));
  return {
    amount,
    unitCost: money4(amount / qty),
    rule: `Partial receipt: remaining WIP cost × ${qty} / ${shareBase} good units still to receive`
  };
}

function expenseEligible(expense) {
  const label = `${expense?.expenseType || ''} ${expense?.description || ''}`;
  return !INELIGIBLE_EXPENSE.test(label);
}

function categoryLabel(category) {
  const map = {
    electricity: 'Electricity',
    factory_rent: 'Factory rent allocation',
    supervisor_wages: 'Supervisor wages',
    consumables: 'Consumables',
    repair_maintenance: 'Repair / maintenance',
    subcontracting: 'Subcontracting',
    quality_testing: 'Quality / testing',
    freight_production: 'Freight within production',
    custom: 'Custom production cost'
  };
  return map[category] || category;
}

module.exports = {
  PRODUCTION_CATEGORIES,
  money,
  money4,
  uniqueWorkMinutes,
  jobCardMinutes,
  jobCardCost,
  resolveLabourRate,
  resolveMachineRate,
  machineRateIncludesUtilities,
  plannedBomBreakdown,
  plannedOverhead,
  consumedMaterialCost,
  allocateAdditionalCost,
  receiptAllocation,
  expenseEligible,
  categoryLabel
};
