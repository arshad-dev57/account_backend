'use strict';

const { randomUUID } = require('crypto');
const prisma = require('../prisma/client');
const { registry } = require('./mfgDocumentRegistry');
const workflow = require('../utils/manufacturingWorkflow');

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || {};
  }
}

const COLUMN_INDEX = (() => {
  const fs = require('fs');
  const path = require('path');
  const index = {};
  try {
    const src = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
    for (const match of src.matchAll(/^model (Manufacturing[A-Za-z]+) \{([\s\S]*?)^\}/gm)) {
      const [, model, body] = match;
      const columns = new Set();
      const scalars = new Set(['String', 'Int', 'Float', 'Boolean', 'DateTime', 'Json', 'Decimal', 'BigInt']);
      for (const line of body.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 2) continue;
        if (parts[0].startsWith('@') || parts[0].startsWith('//')) continue;
        const type = String(parts[1]).replace(/[?[\]]/g, '');
        if (scalars.has(type)) columns.add(parts[0]);
      }
      index[model] = { columns };
    }
  } catch (error) {
    console.error('[mfg-docs] schema index unavailable', error.message);
  }
  return index;
})();

function modelHasColumn(model, name) {
  const pascal = model[0].toUpperCase() + model.slice(1);
  return Boolean(COLUMN_INDEX[pascal]?.columns.has(name));
}

function definition(resource) {
  const def = registry[resource];
  if (!def) throw new HttpError(404, `Unknown Manufacturing document: ${resource}`);
  if (def.available === false) throw new HttpError(404, `${def.doctype} is not available yet`);
  return def;
}

function modelClient(def) {
  if (!def.model) throw new HttpError(404, `${def.doctype} is not available yet`);
  const client = prisma[def.model];
  if (!client) throw new HttpError(500, `Manufacturing model not wired: ${def.model}`);
  return client;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function ymd(value) {
  if (!value) return '';
  if (typeof value === 'string' && DATE_ONLY.test(value)) return value.slice(0, 10);
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

function toDate(value) {
  if (value === 'today') return new Date(`${ymd(new Date())}T00:00:00.000Z`);
  const key = ymd(value);
  return key ? new Date(`${key}T00:00:00.000Z`) : null;
}

function toDateTime(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function userIdOf(req) {
  return String(req.user?.id || req.user?._id || '');
}

const {
  allocateManufacturingNumber
} = require('./documentNumberingService');

async function nextNumber(delegate, field, prefix, companyId, opts = {}) {
  // Prefer Settings → Invoice Numbers (Manufacturing series).
  try {
    return await allocateManufacturingNumber(companyId, {
      resource: opts.resource,
      documentType: opts.documentType,
      prefix,
      tx: opts.tx,
      manualNumber: opts.manualNumber
    });
  } catch (err) {
    // Last-resort local sequence if numbering settings are unavailable
    const latest = await delegate.findFirst({
      where: { companyId, [field]: { startsWith: `${prefix}-` } },
      orderBy: { createdAt: 'desc' },
      select: { [field]: true }
    });
    const raw = latest?.[field] || '';
    const match = String(raw).match(/(\d+)$/);
    const next = (match ? Number(match[1]) : 0) + 1;
    return `${prefix}-${String(next).padStart(5, '0')}`;
  }
}

const LINK_TARGETS = {
  product: {
    model: 'product',
    column: 'name',
    extraCols: ['sku', 'stockUnitName', 'costPrice', 'averageCost', 'lastPurchasePrice'],
    compose: (row) => (row.sku ? `${row.name} (${row.sku})` : row.name)
  },
  bom: {
    model: 'manufacturingBOM',
    column: 'bomNumber',
    extraCols: ['productName', 'productId', 'status', 'routingId', 'quantity', 'isDefault'],
    compose: (row) => {
      const base = row.productName ? `${row.bomNumber} · ${row.productName}` : row.bomNumber;
      return row.status && row.status !== 'Active' ? `${base} (${row.status})` : base;
    }
  },
  routing: {
    model: 'manufacturingRouting',
    column: 'routingNumber',
    extraCols: ['productName', 'productId', 'status'],
    compose: (row) => {
      const base = row.productName ? `${row.routingNumber} · ${row.productName}` : row.routingNumber;
      return row.status && row.status !== 'Active' ? `${base} (${row.status})` : base;
    }
  },
  workstation: { model: 'manufacturingWorkCenter', column: 'name', extraCols: ['workCenterCode'] },
  'workstation-type': { model: 'manufacturingWorkstationType', column: 'name' },
  warehouse: {
    model: 'location',
    column: 'name',
    extraCols: ['type', 'code'],
    compose: (row) => (row.code ? `${row.name} (${row.code})` : row.name)
  },
  'work-order': {
    model: 'manufacturingProductionOrder',
    column: 'orderNumber',
    extraCols: ['productName', 'productId', 'bomId', 'routingId', 'plannedQuantity', 'status', 'salesOrderReference'],
    compose: (row) =>
      row.productName ? `${row.orderNumber} · ${row.productName}` : row.orderNumber
  },
  'sales-order': {
    model: 'order',
    column: 'orderNumber',
    extraCols: ['customerName'],
    compose: (row) => (row.customerName ? `${row.orderNumber} · ${row.customerName}` : row.orderNumber)
  },
  'job-card': { model: 'manufacturingWorkOrder', column: 'workOrderNumber' },
  operation: { model: 'manufacturingOperation', column: 'name' },
  'plant-floor': { model: 'manufacturingPlantFloor', column: 'name' },
  company: { model: 'company', column: 'name' },
  employee: {
    model: 'hrEmployee',
    column: 'employeeName',
    extraCols: ['employeeCode'],
    compose: (row) =>
      row.employeeCode ? `${row.employeeName} (${row.employeeCode})` : row.employeeName
  }
};

function linkTarget(resource) {
  if (LINK_TARGETS[resource]) return { ...LINK_TARGETS[resource], resource };
  if (registry[resource]?.model) {
    const def = registry[resource];
    let column = def.titleField;
    if (!column || !modelHasColumn(def.model, column)) {
      column = modelHasColumn(def.model, 'name') ? 'name' : 'id';
    }
    return { model: def.model, column, resource };
  }
  return null;
}

function selectFor(target) {
  const select = { id: true, [target.column]: true };
  for (const col of target.extraCols || []) select[col] = true;
  if (modelHasColumn(target.model, 'disabled')) select.disabled = true;
  return select;
}

function labelOf(target, row) {
  if (!row) return '';
  return target.compose ? target.compose(row) : String(row[target.column] ?? row.id);
}

function scopeFor(target, companyId) {
  if (target.resource === 'company') return { id: companyId };
  return { companyId };
}

async function findLink(companyId, target, value, byColumn = false) {
  const client = prisma[target.model];
  if (!client) return null;
  const where = scopeFor(target, companyId);
  where[byColumn ? target.column : 'id'] = String(value);
  return client.findFirst({ where, select: selectFor(target) }).catch(() => null);
}

function prismaModelMeta(delegateName) {
  try {
    const { Prisma } = require('@prisma/client');
    const pascal = String(delegateName || '');
    const modelName = pascal ? pascal[0].toUpperCase() + pascal.slice(1) : '';
    return (Prisma.dmmf?.datamodel?.models || []).find((model) => model.name === modelName) || null;
  } catch {
    return null;
  }
}

function isSearchableColumn(delegateName, column) {
  const model = prismaModelMeta(delegateName);
  if (!model) return true;
  const field = (model.fields || []).find((item) => item.name === column);
  return Boolean(field && field.kind === 'scalar' && field.type === 'String');
}

async function resolveJsonTableLinks(def, data, companyId) {
  for (const field of def.fields || []) {
    if (field.t !== 'table' || def.children?.[field.n]) continue;
    const rows = Array.isArray(data[field.n]) ? data[field.n] : null;
    if (!rows) continue;
    for (const row of rows) {
      for (const rf of field.rows || []) {
        if (rf.t !== 'link' || !row?.[rf.n]) continue;
        const target = linkTarget(rf.o);
        if (!target) continue;
        const found = (await findLink(companyId, target, row[rf.n])) || (await findLink(companyId, target, row[rf.n], true));
        if (!found) throw new HttpError(400, `${rf.l}: "${row[rf.n]}" was not found`);
        row[rf.n] = found.id;
      }
    }
  }
}

function dateFilterField(def) {
  return (def.fields || []).find(
    (field) => (field.t === 'date' || field.t === 'datetime') && modelHasColumn(def.model, field.n)
  ) || null;
}

function descriptorOf(resource) {
  const def = registry[resource];
  if (!def || def.available === false) return null;
  return {
    resource,
    doctype: def.doctype,
    workspace: def.workspace || 'manufacturing',
    section: def.section || null,
    titleField: def.titleField || null,
    statuses: def.statuses || null,
    actions: def.actions || [],
    buttons: def.buttons || [],
    columns: def.columns || [],
    search: def.search || [],
    employeeScoped: false,
    readOnly: Boolean(def.singleton),
    kanban: false,
    filters: {
      dateField: dateFilterField(def)?.n || null,
      status: Boolean(def.statuses?.length),
      department: false
    },
    fields: def.fields || [],
    singleton: Boolean(def.singleton)
  };
}

function descriptors(workspace) {
  return Object.keys(registry)
    .filter((key) => {
      const def = registry[key];
      if (def.available === false) return false;
      if (workspace && def.workspace && def.workspace !== workspace) return false;
      return Boolean(def.model);
    })
    .map((key) => descriptorOf(key));
}

function coerce(field, raw) {
  const t = field.t;
  const empty = raw === undefined || raw === null || raw === '';
  if (t === 'table') {
    if (empty) return [];
    const rows = Array.isArray(raw) ? raw : [];
    return rows.map((row) => {
      const out = {};
      for (const rf of field.rows || []) {
        const v = coerce(rf, row?.[rf.n]);
        if (v !== undefined) out[rf.n] = v;
      }
      return out;
    });
  }
  if (t === 'bool') {
    if (empty) return field.d === undefined ? false : Boolean(field.d);
    return raw === true || raw === 'true' || Number(raw) === 1;
  }
  if (t === 'int') {
    if (empty) return field.d === undefined ? undefined : Number(field.d);
    const n = parseInt(String(raw), 10);
    if (Number.isNaN(n)) throw new HttpError(400, `${field.l} must be a number`);
    return n;
  }
  if (t === 'float' || t === 'currency') {
    if (empty) return field.d === undefined ? undefined : Number(field.d);
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new HttpError(400, `${field.l} must be a number`);
    return n;
  }
  if (t === 'date') {
    if (empty) {
      if (field.d === 'today') return toDate('today');
      return field.d ? toDate(field.d) : undefined;
    }
    const d = toDate(raw);
    if (!d) throw new HttpError(400, `${field.l} must be a valid date`);
    return d;
  }
  if (t === 'datetime') {
    if (empty) return undefined;
    const d = toDateTime(raw);
    if (!d) throw new HttpError(400, `${field.l} must be a valid date and time`);
    return d;
  }
  if (t === 'select') {
    if (empty) return field.d !== undefined ? String(field.d) : undefined;
    const value = String(raw);
    // Job Card operations are dynamic (routing / BOM) — registry o is only a seed default.
    if (field.n === 'operationName') return value;
    if ((field.o || []).length && !(field.o || []).includes(value)) {
      throw new HttpError(400, `${field.l} must be one of: ${(field.o || []).join(', ')}`);
    }
    return value;
  }
  if (empty) return field.d === undefined ? undefined : String(field.d);
  return String(typeof raw === 'object' ? JSON.stringify(raw) : raw).trim();
}

async function resolveProductName(companyId, productId) {
  if (!productId) return '';
  const product = await prisma.product.findFirst({
    where: { id: String(productId), companyId },
    select: { id: true, name: true }
  });
  if (!product) throw new HttpError(400, 'Item was not found in this company');
  return product.name;
}

function money4(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10000) / 10000;
}

function bomCache() {
  return { products: new Map(), boms: new Map(), workstations: new Map(), workstationTypes: new Map(), priceLists: new Map() };
}

async function cachedProduct(companyId, productId, cache) {
  const id = String(productId || '');
  if (!id) return null;
  if (cache.products.has(id)) return cache.products.get(id);
  const product = await prisma.product.findFirst({
    where: { id, companyId },
    select: {
      id: true,
      name: true,
      sku: true,
      stockUnitName: true,
      costPrice: true,
      averageCost: true,
      lastPurchasePrice: true
    }
  });
  cache.products.set(id, product);
  return product;
}

async function priceListRate(companyId, buyingPriceList, productId, cache) {
  const key = String(buyingPriceList || '').trim();
  if (!key || !productId) return 0;
  if (!cache.priceLists.has(key)) {
    const list = await prisma.tradingPriceList.findFirst({
      where: {
        companyId,
        isActive: true,
        OR: [{ name: key }, { code: key }, { id: key }]
      },
      select: { id: true }
    });
    cache.priceLists.set(key, list);
  }
  const list = cache.priceLists.get(key);
  if (!list) return 0;
  const item = await prisma.tradingPriceListItem.findFirst({
    where: { priceListId: list.id, productId: String(productId) },
    orderBy: { minQty: 'asc' },
    select: { unitPrice: true }
  });
  return Number(item?.unitPrice || 0);
}

async function componentRate(companyId, bom, component, cache) {
  const posted = Number(component.rate) || 0;
  const product = await cachedProduct(companyId, component.componentId, cache);
  const source = String(bom.rmCostAsPer || 'Valuation Rate');
  let sourced = 0;
  if (source === 'Last Purchase Rate') sourced = Number(product?.lastPurchasePrice || 0);
  else if (source === 'Price List') sourced = await priceListRate(companyId, bom.buyingPriceList, component.componentId, cache);
  else sourced = Number(product?.averageCost || product?.costPrice || 0);
  if (!(sourced > 0)) sourced = Number(product?.costPrice || 0);
  if (bom.refreshRates) return sourced || posted;
  return posted || sourced;
}

async function findWorkCenter(companyId, value, cache) {
  const key = String(value || '').trim();
  if (!key) return null;
  if (cache.workstations.has(key)) return cache.workstations.get(key);
  const select = { id: true, costPerHour: true, labourHourRate: true, workstationTypeId: true, name: true };
  let workstation = await prisma.manufacturingWorkCenter.findFirst({
    where: { id: key, companyId },
    select
  });
  if (!workstation) {
    workstation = await prisma.manufacturingWorkCenter.findFirst({
      where: { name: { equals: key, mode: 'insensitive' }, companyId },
      select
    });
  }
  cache.workstations.set(key, workstation);
  if (workstation?.id) cache.workstations.set(workstation.id, workstation);
  return workstation;
}

async function workstationRate(companyId, operation, cache) {
  const workstationId = String(operation.workstation || '');
  const typeId = String(operation.workstationType || '');
  const workstation = await findWorkCenter(companyId, workstationId, cache);
  const resolvedTypeId = typeId || workstation?.workstationTypeId || '';
  let type = null;
  if (resolvedTypeId) {
    if (!cache.workstationTypes.has(resolvedTypeId)) {
      cache.workstationTypes.set(
        resolvedTypeId,
        await prisma.manufacturingWorkstationType.findFirst({
          where: { id: resolvedTypeId, companyId },
          select: {
            id: true,
            hourRate: true,
            hourRateLabour: true,
            hourRateElectricity: true,
            hourRateConsumable: true,
            hourRateRent: true
          }
        })
      );
    }
    type = cache.workstationTypes.get(resolvedTypeId);
  }
  return Number(workstation?.costPerHour || 0) || Number(type?.hourRate || 0);
}

async function workstationSplitRates(companyId, operation, cache) {
  const calc = require('./mfgCostingCalc');
  const workstationId = String(operation.workstation || '');
  const typeId = String(operation.workstationType || '');
  const workstation = await findWorkCenter(companyId, workstationId, cache);
  const resolvedTypeId = typeId || workstation?.workstationTypeId || '';
  let type = null;
  if (resolvedTypeId) {
    if (!cache.workstationTypes.has(resolvedTypeId)) {
      cache.workstationTypes.set(
        resolvedTypeId,
        await prisma.manufacturingWorkstationType.findFirst({
          where: { id: resolvedTypeId, companyId },
          select: {
            id: true,
            hourRate: true,
            hourRateLabour: true,
            hourRateElectricity: true,
            hourRateConsumable: true,
            hourRateRent: true
          }
        })
      );
    }
    type = cache.workstationTypes.get(resolvedTypeId);
  }
  const settingsRow = await prisma.manufacturingSetting.findUnique({ where: { companyId } }).catch(() => null);
  const labour = calc.resolveLabourRate({ workCenter: workstation, workstationType: type, settings: settingsRow?.settings || {} });
  const machine = calc.resolveMachineRate({ workCenter: workstation, workstationType: type });
  return { labour, machine, workstation, type };
}

async function defaultBomForProduct(companyId, productId, cache) {
  const id = String(productId || '');
  if (!id) return null;
  if (cache.boms.has(`product:${id}`)) return cache.boms.get(`product:${id}`);
  const bom = await prisma.manufacturingBOM.findFirst({
    where: { companyId, productId: id, status: { in: ['Active', 'Draft'] } },
    include: { components: true },
    orderBy: [{ isDefault: 'desc' }, { status: 'asc' }, { updatedAt: 'desc' }]
  });
  cache.boms.set(`product:${id}`, bom);
  if (bom) cache.boms.set(bom.id, bom);
  return bom;
}

async function bomById(companyId, bomId, cache) {
  const id = String(bomId || '');
  if (!id) return null;
  if (cache.boms.has(id)) return cache.boms.get(id);
  const bom = await prisma.manufacturingBOM.findFirst({
    where: { id, companyId },
    include: { components: true }
  });
  cache.boms.set(id, bom);
  return bom;
}

async function explodeBomComponents(companyId, bom, components, qty, cache, visited, lines) {
  const bomQty = Number(bom.quantity || 1) || 1;
  const loss = workflow.processLossOptions(bom);
  for (const component of components || []) {
    if (!component.componentId) continue;
    const req = workflow.componentRequirement(component, qty, bomQty, loss);
    const child =
      component.doNotExplode
        ? null
        : component.bomNo
          ? await bomById(companyId, component.bomNo, cache)
          : await defaultBomForProduct(companyId, component.componentId, cache);
    const canExplode =
      child &&
      child.id !== bom.id &&
      !visited.has(child.id) &&
      Array.isArray(child.components) &&
      child.components.length;
    if (canExplode) {
      visited.add(child.id);
      const childQty = req.totalQuantity;
      await explodeBomComponents(companyId, child, child.components, childQty, cache, visited, lines);
      visited.delete(child.id);
      continue;
    }
    const product = await cachedProduct(companyId, component.componentId, cache);
    const rate = Number(component.rate) || 0;
    lines.push({
      itemCode: product?.sku || component.componentId,
      itemName: component.componentName || product?.name || '',
      qty: req.totalQuantity,
      uom: component.unitOfMeasure || product?.stockUnitName || 'Nos',
      rate,
      amount: money4(req.totalQuantity * rate)
    });
  }
}

async function applyBomCosting(bom, components, companyId, options = {}) {
  const cache = options.cache || bomCache();
  const next = { ...bom, refreshRates: Boolean(options.refreshRates) };
  const bomQty = Number(next.quantity || 1) || 1;
  const loss = workflow.processLossOptions(next);
  if (next.productId && !next.uom) {
    const product = await cachedProduct(companyId, next.productId, cache);
    if (product?.stockUnitName) next.uom = product.stockUnitName;
  }

  let operations = Array.isArray(next.operations) ? next.operations : [];
  if (next.withOperations && next.routingId && !operations.length) {
    const routing = await prisma.manufacturingRouting.findFirst({
      where: { id: String(next.routingId), companyId },
      include: { operations: true }
    });
    operations = (routing?.operations || []).map((op) => ({
      operation: op.operationName,
      sequenceId: op.sequence,
      workstation: op.workCenterId,
      timeInMins: Number(op.setupTime || 0) + Number(op.runTime || 0) * bomQty
    }));
  }

  const pricedComponents = [];
  for (const component of components || []) {
    if (!component.componentId) continue;
    const product = await cachedProduct(companyId, component.componentId, cache);
    const rate = await componentRate(companyId, next, component, cache);
    const req = workflow.componentRequirement(component, bomQty, bomQty, loss);
    pricedComponents.push({
      ...component,
      componentName: component.componentName || product?.name || '',
      unitOfMeasure: component.unitOfMeasure || product?.stockUnitName || 'Nos',
      rate,
      estimatedCost: money4(req.totalQuantity * rate)
    });
  }

  const pricedOperations = [];
  const plannedWarnings = [];
  for (const operation of operations) {
    const split = await workstationSplitRates(companyId, operation, cache);
    const hourRate = money4(Number(split.labour.rate || 0) + Number(split.machine.rate || 0)) || await workstationRate(companyId, operation, cache);
    const mins = Number(operation.timeInMins || 0);
    const hours = mins / 60;
    if (mins > 0 && split.labour.missing) {
      plannedWarnings.push(`${operation.operation || 'Operation'}: labour rate is missing. Set Labour Hour Rate on the Workstation, Workstation Type, or Manufacturing Settings.`);
    }
    if (mins > 0 && split.machine.missing) plannedWarnings.push(`${operation.operation || 'Operation'}: machine rate is missing`);
    pricedOperations.push({
      ...operation,
      workstation: split.workstation?.id || operation.workstation,
      hourRate,
      labourHourRate: split.labour.rate,
      machineHourRate: split.machine.rate,
      labourRateSource: split.labour.source,
      machineRateSource: split.machine.source,
      labourCost: money4(hours * split.labour.rate),
      machineCost: money4(hours * split.machine.rate),
      operatingCost: money4(hours * hourRate)
    });
  }

  const secondaryItems = (Array.isArray(next.secondaryItems) ? next.secondaryItems : []).map((row) => {
    const qty = Number(row.qty ?? row.quantity ?? 0) || 0;
    const rate = Number(row.rate || 0) || 0;
    return { ...row, qty, rate, amount: money4(qty * rate) };
  });

  const rawMaterialCost = money4(pricedComponents.reduce((sum, row) => sum + Number(row.estimatedCost || 0), 0));
  let operatingCost = money4(pricedOperations.reduce((sum, row) => sum + Number(row.operatingCost || 0), 0));
  if (next.fgBasedOperatingCost) operatingCost = money4(next.operatingCostPerBomQuantity);
  const labourCost = money4(pricedOperations.reduce((sum, row) => sum + Number(row.labourCost || 0), 0));
  const machineCost = money4(pricedOperations.reduce((sum, row) => sum + Number(row.machineCost || 0), 0));
  const settingsRow = await prisma.manufacturingSetting.findUnique({ where: { companyId } }).catch(() => null);
  const calc = require('./mfgCostingCalc');
  const overhead = calc.plannedOverhead({
    labour: labourCost,
    machine: machineCost,
    labourHours: pricedOperations.reduce((sum, row) => sum + Number(row.timeInMins || 0) / 60, 0),
    settings: settingsRow?.settings || {},
    bomAmount: next.plannedOverheadAmount
  });
  const secondaryItemsCost = money4(secondaryItems.reduce((sum, row) => sum + Number(row.amount || 0), 0));
  const totalEstimatedCost = money4(Math.max(0, rawMaterialCost + operatingCost + overhead.amount - secondaryItemsCost));
  for (const row of pricedComponents) {
    if (Number(row.quantity || 0) > 0 && !(Number(row.rate) > 0)) {
      plannedWarnings.push(`${row.componentName || 'Material'}: valuation rate is missing`);
    }
  }
  const costAllocationPer = 100;
  const costAllocation = totalEstimatedCost;
  const processLossQty = money4(bomQty * ((Number(next.processLossPercentage) || 0) / 100));

  const explodedItems = [];
  await explodeBomComponents(
    companyId,
    { ...next, quantity: bomQty },
    pricedComponents,
    bomQty,
    cache,
    new Set(next.id ? [next.id] : []),
    explodedItems
  );

  return {
    ...next,
    operations: pricedOperations,
    secondaryItems,
    components: pricedComponents,
    rawMaterialCost,
    operatingCost,
    labourCost,
    machineCost,
    overheadCost: overhead.amount,
    secondaryItemsCost,
    totalEstimatedCost,
    costAllocationPer,
    costAllocation,
    processLossQty,
    explodedItems,
    plannedCostWarnings: plannedWarnings,
    plannedCostIncomplete: plannedWarnings.length > 0,
    plannedCostNote: 'BOM planned cost is an estimate. It is not actual stock consumption or finished-goods valuation. Labour uses Workstation / Workstation Type / Settings rates. Factory overhead uses the BOM amount when entered, otherwise Manufacturing Settings.'
  };
}

async function validateAndBuild(def, body, companyId, currentId) {
  const data = {};
  const errors = [];
  const childPayload = {};

  for (const field of def.fields || []) {
    // Hidden system fields still receive defaults on create so Prisma required
    // columns (e.g. BOM effectiveFrom) are populated without appearing on the form.
    if (field.hidden) {
      if (!currentId && field.d !== undefined && !Object.prototype.hasOwnProperty.call(body || {}, field.n)) {
        const coerced = coerce(field, field.d);
        if (coerced !== undefined && modelHasColumn(def.model, field.n)) data[field.n] = coerced;
      }
      continue;
    }
    if (field.ro && field.t !== 'table' && field.n !== 'status') continue;
    if (field.n === 'status' && def.statuses && currentId) continue;

    const supplied = Object.prototype.hasOwnProperty.call(body || {}, field.n) ? body[field.n] : undefined;
    let value = supplied === undefined ? field.d : supplied;

    if (field.r && (value === undefined || value === null || value === '')) {
      errors.push({ field: field.n, message: `${field.l} is required` });
      continue;
    }

    const coerced = coerce(field, value);
    if (coerced === undefined) continue;

    if (field.t === 'table' && def.children?.[field.n]) {
      childPayload[field.n] = coerced;
      continue;
    }

    if (modelHasColumn(def.model, field.n) || def.settingsJson) {
      data[field.n] = coerced;
    }
  }

  if (errors.length) throw new HttpError(400, errors[0].message, { errors });

  // resolve product / item name when a product link is present
  if (data.productId && modelHasColumn(def.model, 'productName')) {
    data.productName = await resolveProductName(companyId, data.productId);
  }
  if (data.itemId && modelHasColumn(def.model, 'itemName')) {
    data.itemName = await resolveProductName(companyId, data.itemId);
  }
  // Quality Inspection: seed item from Work Order when not posted.
  if (def.model === 'manufacturingQualityInspection' && (data.productionOrderId || body?.productionOrderId)) {
    const woId = String(data.productionOrderId || body.productionOrderId);
    const wo = await prisma.manufacturingProductionOrder.findFirst({
      where: { id: woId, companyId },
      select: { productId: true, productName: true }
    });
    if (wo) {
      if (!data.productId) data.productId = wo.productId;
      if (!data.productName) data.productName = wo.productName;
    }
  }

  // Job Card: copy item / BOM / qty / warehouses from the linked Work Order
  // (many of these are read-only on the form so they are not posted by the client).
  if (def.model === 'manufacturingWorkOrder' && (data.productionOrderId || body?.productionOrderId)) {
    const woId = String(data.productionOrderId || body.productionOrderId);
    const wo = await prisma.manufacturingProductionOrder.findFirst({
      where: { id: woId, companyId },
      select: {
        productId: true,
        productName: true,
        bomId: true,
        plannedQuantity: true,
        sourceWarehouseId: true,
        wipWarehouseId: true,
        finishedGoodsWarehouseId: true
      }
    });
    if (wo) {
      if (!data.finishedGood) data.finishedGood = wo.productId;
      if (!data.productionItem) data.productionItem = wo.productId;
      if (!data.itemName) data.itemName = wo.productName;
      if (!data.bomNo && wo.bomId) data.bomNo = wo.bomId;
      if (!data.semiFgBom && wo.bomId) data.semiFgBom = wo.bomId;
      if (data.plannedQuantity === undefined || data.plannedQuantity === null || Number(data.plannedQuantity) === 0) {
        data.plannedQuantity = wo.plannedQuantity;
      }
      if (!data.sourceWarehouse && wo.sourceWarehouseId) data.sourceWarehouse = wo.sourceWarehouseId;
      if (!data.wipWarehouse && (wo.wipWarehouseId || wo.sourceWarehouseId)) {
        data.wipWarehouse = wo.wipWarehouseId || wo.sourceWarehouseId;
      }
      if (!data.targetWarehouse && wo.finishedGoodsWarehouseId) {
        data.targetWarehouse = wo.finishedGoodsWarehouseId;
      }
      if (!data.operationName) data.operationName = 'Manufacture';
      if (!data.stockUom && wo.productId) {
        const product = await prisma.product.findFirst({
          where: { id: wo.productId, companyId },
          select: { stockUnitName: true }
        });
        if (product?.stockUnitName) data.stockUom = product.stockUnitName;
      }
      // Seed raw materials from BOM when the client did not post items
      const itemsEmpty = !Array.isArray(data.items) || data.items.length === 0;
      if (itemsEmpty && wo.bomId) {
        const bom = await prisma.manufacturingBOM.findFirst({
          where: { id: wo.bomId, companyId },
          include: { components: true }
        });
        if (bom?.components?.length) {
          const qty = Number(data.plannedQuantity || wo.plannedQuantity || 1);
          const loss = workflow.processLossOptions(bom);
          data.items = bom.components.map((c) => {
            const req = workflow.componentRequirement(c, qty, bom.quantity || 1, loss);
            return {
              itemCode: c.componentId,
              itemName: c.componentName,
              sourceWarehouse: wo.sourceWarehouseId || null,
              requiredQty: req.totalQuantity,
              normalQty: req.normalQuantity,
              expectedDamageQty: req.expectedDamageQuantity,
              transferredQty: 0,
              consumedQty: 0,
              damagedQty: 0
            };
          });
          if (!data.qualityInspectionTemplate) {
            if (bom.qualityInspectionTemplate) {
              data.qualityInspectionTemplate = bom.qualityInspectionTemplate;
            } else if (bom.inspectionRequired) {
              data.qualityInspectionTemplate = 'Required';
            }
          }
        }
      }
    }
  }

  // ERPNext BOM "Is Active" is independent of draft/submit. We only demote
  // Active → Draft when unchecked; Submit action still promotes Draft → Active.
  if (Object.prototype.hasOwnProperty.call(body || {}, 'isActive') && modelHasColumn(def.model, 'status')) {
    const active = body.isActive === true || body.isActive === 'true' || body.isActive === 1;
    if (!active && (data.status === 'Active' || data.status === undefined)) {
      data.status = 'Draft';
    }
  }
  delete data.isActive;

  // validate link fields — always persist the linked record id so pickers round-trip
  for (const field of def.fields || []) {
    if (field.t !== 'link' || data[field.n] === undefined || data[field.n] === null || data[field.n] === '') continue;
    const target = linkTarget(field.o);
    if (!target) continue;
    const found = (await findLink(companyId, target, data[field.n])) || (await findLink(companyId, target, data[field.n], true));
    if (!found) throw new HttpError(400, `${field.l}: "${data[field.n]}" was not found in this company`);
    data[field.n] = found.id;
  }

  for (const [tableName, rows] of Object.entries(childPayload)) {
    const childDef = def.children[tableName];
    const mapped = [];
    for (const row of rows) {
      if (tableName === 'components' && !row.componentId) continue;
      if (row.componentId && !row.componentName) {
        row.componentName = await resolveProductName(companyId, row.componentId);
      }
      for (const rf of (def.fields.find((f) => f.n === tableName)?.rows || [])) {
        if (rf.t !== 'link' || !row[rf.n]) continue;
        const target = linkTarget(rf.o);
        if (!target) continue;
        const found = (await findLink(companyId, target, row[rf.n])) || (await findLink(companyId, target, row[rf.n], true));
        if (!found) throw new HttpError(400, `${rf.l}: "${row[rf.n]}" was not found`);
        row[rf.n] = found.id;
      }
      try {
        mapped.push(childDef.mapRow(row));
      } catch (error) {
        throw new HttpError(error.status || 400, error.message);
      }
    }
    childPayload[tableName] = mapped;
  }

  await resolveJsonTableLinks(def, data, companyId);

  if (def.model === 'manufacturingBOM') {
    const costed = await applyBomCosting(
      { ...body, ...data, id: currentId || body?.id },
      childPayload.components || [],
      companyId,
      { refreshRates: true }
    );
    childPayload.components = costed.components;
    data.uom = costed.uom || data.uom;
    data.operations = costed.operations;
    data.secondaryItems = costed.secondaryItems;
    data.rawMaterialCost = costed.rawMaterialCost;
    data.operatingCost = costed.operatingCost;
    data.labourCost = costed.labourCost;
    data.machineCost = costed.machineCost;
    data.overheadCost = costed.overheadCost;
    data.secondaryItemsCost = costed.secondaryItemsCost;
    data.totalEstimatedCost = costed.totalEstimatedCost;
    data.costAllocationPer = costed.costAllocationPer;
    data.costAllocation = costed.costAllocation;
    data.processLossQty = costed.processLossQty;
    data.explodedItems = costed.explodedItems;
  } else if (def.children?.components && childPayload.components) {
    const bomQty = Number(data.quantity || 1) || 1;
    childPayload.components = childPayload.components.map((c) => {
      const req = workflow.componentRequirement(c, bomQty, bomQty);
      const rate = Number(c.rate) || 0;
      const estimatedCost = Math.round(req.totalQuantity * rate * 10000) / 10000;
      return { ...c, estimatedCost: estimatedCost || c.estimatedCost };
    });
  }
  if (def.children?.operations && childPayload.operations) {
    data.totalEstimatedTime = childPayload.operations.reduce(
      (s, o) => s + Number(o.setupTime || 0) + Number(o.runTime || 0),
      0
    );
    data.totalEstimatedCost = childPayload.operations.reduce((s, o) => s + Number(o.estimatedCost || 0), 0);
  }

  if (modelHasColumn(def.model, 'processLossQty') && data.processLossPercentage !== undefined && data.quantity !== undefined) {
    data.processLossQty = (Number(data.quantity) || 0) * ((Number(data.processLossPercentage) || 0) / 100);
  }

  if (Array.isArray(data.poItems) && modelHasColumn(def.model, 'totalPlannedQty')) {
    data.totalPlannedQty = data.poItems.reduce((s, row) => s + Number(row.plannedQty || 0), 0);
  }

  if (modelHasColumn(def.model, 'remainingQuantity') && data.plannedQuantity !== undefined && data.producedQuantity === undefined) {
    data.remainingQuantity = Number(data.plannedQuantity) || 0;
  }

  return { data, childPayload };
}

async function enrichJobCardsFromWorkOrders(rows, companyId) {
  const linked = rows.filter((r) => r.productionOrderId);
  if (!linked.length) return;
  const woIds = [...new Set(linked.map((r) => r.productionOrderId).filter(Boolean))];
  const orders = await prisma.manufacturingProductionOrder.findMany({
    where: { companyId, id: { in: woIds } },
    select: {
      id: true,
      productId: true,
      productName: true,
      bomId: true,
      sourceWarehouseId: true,
      wipWarehouseId: true,
      finishedGoodsWarehouseId: true,
      plannedQuantity: true,
      salesOrderReference: true
    }
  });
  const byId = new Map(orders.map((o) => [o.id, o]));
  const productIds = [...new Set(orders.map((o) => o.productId).filter(Boolean))];
  const products = productIds.length
    ? await prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, name: true, stockUnitName: true, sku: true }
      })
    : [];
  const productById = new Map(products.map((p) => [p.id, p]));

  for (const row of rows) {
    const wo = byId.get(row.productionOrderId);
    if (!wo) continue;
    const product = productById.get(wo.productId);
    if (!row.finishedGood) row.finishedGood = wo.productId;
    if (!row.productionItem) row.productionItem = wo.productId;
    if (!row.itemName) row.itemName = wo.productName || product?.name || null;
    if (!row.bomNo && wo.bomId) row.bomNo = wo.bomId;
    if (!row.semiFgBom && wo.bomId) row.semiFgBom = wo.bomId;
    if (!row.stockUom) row.stockUom = product?.stockUnitName || 'Nos';
    if (!row.postingDate) row.postingDate = row.createdAt || new Date();
    if (!row.sourceWarehouse && wo.sourceWarehouseId) row.sourceWarehouse = wo.sourceWarehouseId;
    if (!row.wipWarehouse && (wo.wipWarehouseId || wo.sourceWarehouseId)) {
      row.wipWarehouse = wo.wipWarehouseId || wo.sourceWarehouseId;
    }
    if (!row.targetWarehouse && wo.finishedGoodsWarehouseId) {
      row.targetWarehouse = wo.finishedGoodsWarehouseId;
    }
    if (!row.salesOrderReference && wo.salesOrderReference) {
      row.salesOrderReference = wo.salesOrderReference;
    }
    const planned = Number(row.plannedQuantity) || 0;
    const completed = Number(row.completedQuantity) || 0;
    if (!row.pendingQty) row.pendingQty = Math.max(0, planned - completed);
    if (row.operationName && !row.operationNameLabel) row.operationNameLabel = row.operationName;
  }
}

/** Write QI number onto Job Card.qualityInspection when a QI is linked to that JC. */
async function linkQualityInspectionToJobCard(tx, { companyId, workOrderId, inspectionNumber, id }) {
  const jcId = workOrderId ? String(workOrderId) : '';
  if (!jcId || !companyId) return;
  const qiRef = String(inspectionNumber || id || '').trim();
  if (!qiRef) return;
  await tx.manufacturingWorkOrder.updateMany({
    where: { id: jcId, companyId },
    data: { qualityInspection: qiRef }
  });
}

/** Fill blank Job Card QI field from related Quality Inspection rows (display + soft backfill). */
async function syncJobCardQualityInspections(rows, companyId) {
  const need = rows.filter((r) => r.id && !String(r.qualityInspection || '').trim());
  if (!need.length) return;
  const jcIds = need.map((r) => r.id);
  const qis = await prisma.manufacturingQualityInspection.findMany({
    where: { companyId, workOrderId: { in: jcIds } },
    select: {
      id: true,
      workOrderId: true,
      inspectionNumber: true,
      result: true,
      updatedAt: true
    },
    orderBy: [{ updatedAt: 'desc' }]
  });
  const byJc = new Map();
  for (const qi of qis) {
    if (!qi.workOrderId || byJc.has(qi.workOrderId)) continue;
    byJc.set(qi.workOrderId, qi);
  }
  const backfill = [];
  for (const row of rows) {
    if (String(row.qualityInspection || '').trim()) continue;
    const qi = byJc.get(row.id);
    if (!qi) continue;
    const ref = qi.inspectionNumber || qi.id;
    row.qualityInspection = ref;
    backfill.push({ id: row.id, qualityInspection: ref });
  }
  // Persist so the field stays filled after refresh / without relying on decorate alone.
  if (backfill.length) {
    await Promise.all(
      backfill.map((row) =>
        prisma.manufacturingWorkOrder
          .updateMany({
            where: {
              id: row.id,
              companyId,
              OR: [{ qualityInspection: null }, { qualityInspection: '' }]
            },
            data: { qualityInspection: row.qualityInspection }
          })
          .catch(() => null)
      )
    );
  }
}

async function syncJobCardTransfersFromIssues(rows, companyId) {
  const woIds = [...new Set(rows.map((r) => r.productionOrderId).filter(Boolean))];
  if (!woIds.length) return;
  const [issues, reservations] = await Promise.all([
    prisma.manufacturingMaterialIssue.findMany({
      where: { companyId, productionOrderId: { in: woIds } },
      select: {
        productionOrderId: true,
        componentId: true,
        issuedQuantity: true,
        unitOfMeasure: true,
        componentName: true
      }
    }),
    prisma.manufacturingMaterialReservation.findMany({
      where: { companyId, productionOrderId: { in: woIds } },
      select: {
        productionOrderId: true,
        componentId: true,
        requiredQuantity: true,
        normalQuantity: true,
        expectedDamageQuantity: true,
        actualConsumedQuantity: true,
        actualDamagedQuantity: true,
        usageRecorded: true
      }
    })
  ]);
  const usageByOrder = new Map();
  for (const reservation of reservations) {
    if (!usageByOrder.has(reservation.productionOrderId)) usageByOrder.set(reservation.productionOrderId, new Map());
    usageByOrder.get(reservation.productionOrderId).set(reservation.componentId, reservation);
  }
  const productIds = [...new Set(issues.map((i) => i.componentId).filter(Boolean))];
  const products = productIds.length
    ? await prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, stockUnitName: true, name: true }
      })
    : [];
  const productById = new Map(products.map((p) => [p.id, p]));

  const byOrder = new Map();
  for (const iss of issues) {
    const key = iss.productionOrderId;
    if (!byOrder.has(key)) byOrder.set(key, new Map());
    const map = byOrder.get(key);
    const prev = map.get(iss.componentId) || { qty: 0, uom: null, name: null };
    map.set(iss.componentId, {
      qty: prev.qty + Number(iss.issuedQuantity || 0),
      uom: iss.unitOfMeasure || prev.uom || productById.get(iss.componentId)?.stockUnitName || 'Nos',
      name: iss.componentName || prev.name || productById.get(iss.componentId)?.name || null
    });
  }
  for (const row of rows) {
    const issued = byOrder.get(row.productionOrderId);
    const usage = usageByOrder.get(row.productionOrderId);
    if (!issued && !usage) {
      row.materialsIssueSummary = Array.isArray(row.items) && row.items.length
        ? `${row.items.length} material line(s) — none issued yet`
        : '';
      continue;
    }
    const items = Array.isArray(row.items) ? row.items.map((item) => ({ ...item })) : [];
    let linesIssued = 0;
    for (const item of items) {
      const code = item.itemCode || item.componentId || item.productId;
      const hit = issued?.get(code);
      const qty = Number(hit?.qty || 0);
      const reserved = usage?.get(code);
      // WO Issue Materials posts stock-out as transferred. Actual consumed / damaged stay as recorded.
      item.transferredQty = qty;
      if (reserved) {
        item.requiredQty = Number(reserved.requiredQuantity || item.requiredQty || 0);
        item.normalQty = Number(reserved.normalQuantity || 0);
        item.expectedDamageQty = Number(reserved.expectedDamageQuantity || 0);
        item.consumedQty = reserved.usageRecorded ? Number(reserved.actualConsumedQuantity || 0) : 0;
        item.damagedQty = reserved.usageRecorded ? Number(reserved.actualDamagedQuantity || 0) : 0;
        item.usageRecorded = Boolean(reserved.usageRecorded);
      } else if (!item.usageRecorded) {
        item.consumedQty = Number(item.consumedQty || 0);
        item.damagedQty = Number(item.damagedQty || 0);
      }
      if (!item.uom) {
        item.uom = hit?.uom || productById.get(code)?.stockUnitName || item.unitOfMeasure || 'Nos';
      }
      if (qty > 0) linesIssued += 1;
    }
    for (const [componentId, hit] of (issued || new Map()).entries()) {
      if (items.some((item) => (item.itemCode || item.componentId) === componentId)) continue;
      items.push({
        itemCode: componentId,
        itemName: hit.name,
        uom: hit.uom || 'Nos',
        requiredQty: hit.qty,
        transferredQty: hit.qty,
        consumedQty: 0,
        damagedQty: 0
      });
      linesIssued += 1;
    }
    row.items = items;
    // Do not store a cross-UOM numeric total — keep 0 / unused; UI field is hidden.
    row.transferredQty = 0;
    row.materialsIssueSummary = `${linesIssued} of ${items.length} line(s) issued (see Transferred / Consumed per UOM)`;
    if (row.totalTimeInMins != null) {
      row.totalTimeInMins = Math.round(Number(row.totalTimeInMins) * 100) / 100;
    }
  }
}

async function attachWorkOrderMaterials(rows, companyId) {
  for (const row of rows) {
    const bomQty = Number(row.bom?.quantity || 1) || 1;
    const planned = Number(row.plannedQuantity || 0);
    const reservations = row.materialReservations || [];
    const components = row.bom?.components || [];
    const source = reservations.length
      ? reservations
      : components.map((c) => {
          const req = workflow.componentRequirement(c, planned, bomQty, workflow.processLossOptions(row.bom));
          return {
            componentId: c.componentId,
            componentName: c.componentName,
            requiredQuantity: req.totalQuantity,
            normalQuantity: req.normalQuantity,
            expectedDamageQuantity: req.expectedDamageQuantity,
            actualConsumedQuantity: 0,
            actualDamagedQuantity: 0,
            usageRecorded: false,
            materialIssues: [],
            unitOfMeasure: c.unitOfMeasure
          };
        });
    row.materialRequirements = source.map((r) => {
      const issued = (r.materialIssues || []).reduce((s, i) => s + Number(i.issuedQuantity || 0), 0);
      const component = components.find((c) => c.componentId === r.componentId);
      const breakdown = workflow.reservationBreakdown(r, component, planned, bomQty);
      return {
        reservationId: r.id || null,
        productId: r.componentId,
        productName: r.componentName,
        unit: r.unitOfMeasure || component?.unitOfMeasure || '',
        plannedNormal: breakdown.normalQuantity,
        expectedDamage: breakdown.expectedDamageQuantity,
        totalRequirement: breakdown.totalQuantity,
        issuedQty: issued,
        actualNormal: breakdown.usageRecorded ? breakdown.actualConsumedQuantity : 0,
        actualDamage: breakdown.usageRecorded ? breakdown.actualDamagedQuantity : 0,
        damageVariance: breakdown.usageRecorded ? breakdown.actualDamageVariance : null,
        normalVariance: breakdown.usageRecorded ? breakdown.actualNormalVariance : null,
        usageRecorded: breakdown.usageRecorded
      };
    });
    row.completionReport = {
      plannedQuantity: planned,
      producedQuantity: Number(row.producedQuantity || 0),
      processLossQty: Number(row.scrapQuantity || 0),
      materials: row.materialRequirements
    };
  }
  void companyId;
}

async function decorate(def, rows, companyId) {
  const out = rows.map((r) => ({ ...r }));
  if (def.model === 'manufacturingWorkOrder') {
    await enrichJobCardsFromWorkOrders(out, companyId);
    await syncJobCardTransfersFromIssues(out, companyId);
    await syncJobCardQualityInspections(out, companyId);
  }
  const linkFields = (def.fields || []).filter((f) => f.t === 'link');
  for (const field of linkFields) {
    const target = linkTarget(field.o);
    if (!target) continue;
    const ids = [...new Set(out.map((r) => r[field.n]).filter(Boolean))];
    if (!ids.length) continue;
    const client = prisma[target.model];
    if (!client) continue;
    const found = await client.findMany({ where: { id: { in: ids } }, select: selectFor(target) });
    const map = new Map(found.map((f) => [f.id, labelOf(target, f)]));
    for (const row of out) {
      const fromDb = map.get(row[field.n]) || '';
      if (fromDb) row[`${field.n}Label`] = fromDb;
      else if (row[field.n] && !row[`${field.n}Label`]) {
        // Free-text stored in a link column (legacy) — show the text itself
        row[`${field.n}Label`] = String(row[field.n]);
      }
    }
  }
  if (def.model === 'manufacturingBOM') {
    // Match ERPNext: Is Active stays checked for Draft + Active; clear only when Obsolete.
    const cache = bomCache();
    for (const row of out) {
      row.isActive = String(row.status || '') !== 'Obsolete';
      const costed = await applyBomCosting(row, row.components || [], companyId, { cache });
      const bomQty = Number(costed.quantity || 1) || 1;
      const loss = workflow.processLossOptions(costed);
      row.uom = costed.uom || row.uom;
      row.operations = costed.operations;
      row.secondaryItems = costed.secondaryItems;
      row.plannedOverheadAmount = Number(row.plannedOverheadAmount || costed.plannedOverheadAmount || 0);
      row.rawMaterialCost = costed.rawMaterialCost;
      row.operatingCost = costed.operatingCost;
      row.labourCost = costed.labourCost;
      row.machineCost = costed.machineCost;
      row.overheadCost = costed.overheadCost;
      row.secondaryItemsCost = costed.secondaryItemsCost;
      row.totalEstimatedCost = costed.totalEstimatedCost;
      row.plannedCostWarnings = costed.plannedCostWarnings;
      row.plannedCostIncomplete = costed.plannedCostIncomplete;
      row.plannedCostNote = costed.plannedCostNote;
      row.costAllocationPer = costed.costAllocationPer;
      row.costAllocation = costed.costAllocation;
      row.processLossQty = costed.processLossQty;
      row.explodedItems = costed.explodedItems;
      row.components = costed.components.map((c) => {
        const per = workflow.componentPerUnit(c, bomQty, loss);
        return {
          ...c,
          expectedDamageMode:
            c.expectedDamageMode ||
            (Number(c.expectedDamageQty) > 0 ? 'qty' : Number(c.scrapPercentage) > 0 ? 'percent' : 'none'),
          normalQtyPerUnit: per.normalPerUnit,
          expectedDamagePerUnit: per.damagePerUnit,
          totalIssuePerUnit: per.totalPerUnit
        };
      });
    }
  }
  if (def.model === 'manufacturingProductionOrder') {
    await attachWorkOrderMaterials(out, companyId);
    const costing = require('./mfgCostingService');
    for (const row of out) {
      try {
        const built = await costing.buildWorkOrderCosting(prisma, companyId, row.id, { persist: false });
        row.costing = built.snapshot;
        row.plannedCost = built.snapshot.plannedCost;
        row.actualCost = built.snapshot.actualCost;
        row.unitCost = built.snapshot.unitCost;
      } catch (error) {
        row.costing = { warnings: [error.message], incomplete: true };
      }
    }
  }
  if (def.model === 'manufacturingWorkOrder') {
    const calc = require('./mfgCostingCalc');
    for (const row of out) {
      const workCenter = row.workCenterId
        ? await prisma.manufacturingWorkCenter.findFirst({ where: { id: row.workCenterId, companyId } })
        : null;
      const machine = row.machineId
        ? await prisma.manufacturingMachine.findFirst({ where: { id: row.machineId, companyId } })
        : null;
      const employee = row.employeeId
        ? await prisma.hrEmployee.findFirst({ where: { id: row.employeeId, companyId }, select: { id: true, salary: true, firstName: true, lastName: true } })
        : null;
      const typeId = row.workstationType || workCenter?.workstationTypeId;
      const workstationType = typeId
        ? await prisma.manufacturingWorkstationType.findFirst({ where: { id: String(typeId), companyId } })
        : null;
      const settings = await prisma.manufacturingSetting.findUnique({ where: { companyId } }).catch(() => null);
      row.operationCosting = calc.jobCardCost(row, {
        employee,
        workstationType,
        workCenter,
        machine,
        settings: settings?.settings || {}
      });
      row.labourCost = row.operationCosting.labourCost;
      row.machineCost = row.operationCosting.machineCost;
    }
  }
  void companyId;
  return out;
}

async function options(target, req, query = {}) {
  const companyId = req.user.companyId;
  const link = linkTarget(target);
  if (!link) return [];
  const client = prisma[link.model];
  if (!client) return [];
  if (target === 'company') {
    const company = await client.findUnique({
      where: { id: companyId },
      select: { id: true, name: true }
    });
    const label = company?.name || req.user?.companyName || companyId;
    if (query.search && !label.toLowerCase().includes(String(query.search).toLowerCase())) {
      return [];
    }
    return [{ id: company?.id || companyId, label, disabled: false }];
  }
  let where = scopeFor(link, companyId);
  // BOM / component pickers: include company products and legacy rows with null companyId
  if (target === 'product') {
    where = { OR: [{ companyId }, { companyId: null }] };
  }
  if (query.search) {
    const searchCols = [link.column, ...(link.extraCols || [])].filter((col) => isSearchableColumn(link.model, col));
    const searchOr = (searchCols.length ? searchCols : [link.column]).map((col) => ({
      [col]: { contains: String(query.search), mode: 'insensitive' }
    }));
    if (where.OR) {
      where = { AND: [{ OR: where.OR }, { OR: searchOr }] };
    } else {
      where.OR = searchOr;
    }
  }
  if (modelHasColumn(link.model, 'disabled') && query.includeDisabled !== 'true') {
    if (where.AND) where.AND.push({ disabled: false });
    else where.disabled = false;
  }
  if (target === 'warehouse') {
    if (modelHasColumn(link.model, 'isActive')) where.isActive = true;
    if (modelHasColumn(link.model, 'isDeleted')) where.isDeleted = false;
  }
  if (target === 'sales-order') {
    where.orderType = 'Sales Order';
    where.isDeleted = false;
    where.isActive = true;
  }
  // Filter BOM / Routing / etc. by finished product when the form passes productId
  if (query.productId && modelHasColumn(link.model, 'productId')) {
    where.productId = String(query.productId);
  }
  if (modelHasColumn(link.model, 'status') && (target === 'bom' || target === 'routing')) {
    // Show Active + Draft so newly created recipes appear; hide Obsolete
    where.status = { in: ['Active', 'Draft'] };
  }
  // Work Order item picker: only products that already have a BOM
  if (target === 'product' && String(query.hasBom || '') === 'true') {
    const bomProducts = await prisma.manufacturingBOM.findMany({
      where: { companyId, status: { in: ['Active', 'Draft'] } },
      select: { productId: true },
      distinct: ['productId']
    });
    const ids = bomProducts.map((b) => b.productId).filter(Boolean);
    const idFilter = { id: { in: ids.length ? ids : ['__none__'] } };
    if (where.AND) where.AND.push(idFilter);
    else if (where.OR) where = { AND: [{ OR: where.OR }, idFilter] };
    else Object.assign(where, idFilter);
  }
  const rows = await client.findMany({
    where,
    select: selectFor(link),
    take: Math.min(Number(query.limit) || (query.search ? 250 : 150), 500),
    orderBy: { [link.column]: 'asc' }
  });
  return rows.map((row) => ({
    id: row.id,
    label: labelOf(link, row),
    disabled: Boolean(row.disabled),
    productId: row.productId || undefined,
    productName: row.productName || undefined,
    routingId: row.routingId || undefined,
    bomId: row.bomId || undefined,
    plannedQuantity: row.plannedQuantity || undefined,
    quantity: row.quantity != null ? Number(row.quantity) : undefined,
    isDefault: row.isDefault != null ? Boolean(row.isDefault) : undefined,
    status: row.status || undefined
  }));
}

async function list(resource, req, query = {}) {
  const def = definition(resource);
  if (def.singleton) {
    const row = await getSingleton(def, req);
    return { rows: row ? [row] : [], total: row ? 1 : 0, limit: 1, offset: 0, doctype: def.doctype };
  }
  const companyId = req.user.companyId;
  const client = modelClient(def);
  const where = { companyId };
  if (query.status) {
    // Quality Inspection uses `result` (not status) as its lifecycle field.
    if (resource === 'quality-inspection' && modelHasColumn(def.model, 'result')) {
      where.result = String(query.status);
    } else if (modelHasColumn(def.model, 'status')) {
      where.status = String(query.status);
    }
  }
  if (query.search && (def.search || []).length) {
    where.OR = def.search.map((field) => ({
      [field]: { contains: String(query.search), mode: 'insensitive' }
    }));
  }
  const dateField = dateFilterField(def);
  if (dateField && (query.from || query.to)) {
    const range = {};
    const start = query.from ? toDate(query.from) : null;
    const end = query.to ? toDate(query.to) : null;
    if (start) range.gte = start;
    if (end) range.lt = new Date(end.getTime() + 86400000);
    if (Object.keys(range).length) where[dateField.n] = range;
  }
  const limit = Math.min(Number(query.limit) || 25, 200);
  const offset = Number(query.offset) || 0;
  const [total, rows] = await Promise.all([
    client.count({ where }),
    client.findMany({
      where,
      include: def.include || undefined,
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset
    })
  ]);
  const decorated = await decorate(def, rows, companyId);
  return { rows: decorated, total, limit, offset, doctype: def.doctype };
}

async function getSingleton(def, req) {
  const companyId = req.user.companyId;
  const client = modelClient(def);
  let row = await client.findFirst({ where: { companyId } });
  if (!row) {
    row = await client.create({
      data: { companyId, settings: {} }
    });
  }
  const settings = row.settings && typeof row.settings === 'object' ? row.settings : {};
  const flat = { id: row.id, companyId, ...settings };
  for (const field of def.fields || []) {
    if (flat[field.n] === undefined && field.d !== undefined) flat[field.n] = field.d;
  }
  return flat;
}

/**
 * Resolve a Link target row for ERPNext-style fetch_from
 * (e.g. productId.name → GET /docs/product/:id).
 */
async function getLinkRecord(resource, id, req) {
  const link = linkTarget(resource);
  if (!link) throw new HttpError(404, `Unknown link target: ${resource}`);
  const client = prisma[link.model];
  if (!client) throw new HttpError(404, `Unknown link target: ${resource}`);
  const companyId = req.user.companyId;
  let row = null;
  if (resource === 'company') {
    row = await client.findFirst({ where: { id: String(id) } });
  } else if (link.model === 'product') {
    row =
      (await client.findFirst({ where: { id: String(id), companyId } })) ||
      (await client.findFirst({ where: { id: String(id) } }));
  } else {
    row = await client.findFirst({
      where: modelHasColumn(link.model, 'companyId')
        ? { id: String(id), companyId }
        : { id: String(id) }
    });
  }
  if (!row) throw new HttpError(404, `${resource} not found`);
  return {
    row,
    meta: {
      doctype: resource,
      statuses: null,
      fields: [],
      actions: [],
      buttons: []
    }
  };
}

async function get(resource, id, req) {
  // Allow fetch_from against link masters that are not Manufacturing doctypes
  // (product, bom, routing, work-order as link row, …)
  if (!registry[resource] && LINK_TARGETS[resource]) {
    return getLinkRecord(resource, id, req);
  }
  // work-order exists as a doctype AND as a link target — use doctype path below
  const def = definition(resource);
  if (def.singleton) {
    const row = await getSingleton(def, req);
    return {
      row,
      meta: {
        doctype: def.doctype,
        statuses: def.statuses || null,
        fields: def.fields || [],
        actions: [],
        buttons: def.buttons || []
      }
    };
  }
  const companyId = req.user.companyId;
  const client = modelClient(def);
  const row = await client.findFirst({
    where: { id: String(id), companyId },
    include: def.include || undefined
  });
  if (!row) throw new HttpError(404, `${def.doctype} not found`);
  const [decorated] = await decorate(def, [row], companyId);
  const status = row.status || null;
  const actions = (def.actions || []).map((action) => ({
    ...action,
    available: !status || (action.from || []).includes(status),
    allowed: !status || (action.from || []).includes(status)
  }));
  const buttons = (def.buttons || [])
    .filter((button) => !button.from || !status || button.from.includes(status))
    .map((button) => ({ ...button, available: true, allowed: true }));
  return {
    row: decorated,
    meta: {
      doctype: def.doctype,
      statuses: def.statuses || null,
      fields: def.fields || [],
      actions,
      buttons
    }
  };
}

async function defaultWarehouseId(companyId, preferred) {
  if (preferred) {
    const found = await prisma.location.findFirst({
      where: { id: String(preferred), companyId, isActive: true },
      select: { id: true }
    });
    if (found) return found.id;
  }
  const fallback = await prisma.location.findFirst({
    where: { companyId, isActive: true },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    select: { id: true }
  });
  return fallback?.id || null;
}

async function applyWorkOrderDefaults(data, companyId) {
  if (!data.bomId && data.productId) {
    const bom = await prisma.manufacturingBOM.findFirst({
      where: { companyId, productId: String(data.productId), status: 'Active' },
      orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }]
    });
    if (bom) {
      data.bomId = bom.id;
      data.bomVersion = bom.version;
      if (!data.routingId && bom.routingId) data.routingId = bom.routingId;
      if (!data.sourceWarehouseId && bom.defaultSourceWarehouse) {
        data.sourceWarehouseId = bom.defaultSourceWarehouse;
      }
      if (!data.finishedGoodsWarehouseId && bom.defaultTargetWarehouse) {
        data.finishedGoodsWarehouseId = bom.defaultTargetWarehouse;
      }
    }
  }
  if (!data.routingId && data.productId) {
    const routing = await prisma.manufacturingRouting.findFirst({
      where: { companyId, productId: String(data.productId), status: 'Active' },
      orderBy: { updatedAt: 'desc' },
      select: { id: true }
    });
    if (routing) data.routingId = routing.id;
  }
  const source = await defaultWarehouseId(companyId, data.sourceWarehouseId);
  if (!source) throw new HttpError(400, 'Source warehouse is required');
  data.sourceWarehouseId = source;
  data.finishedGoodsWarehouseId =
    (await defaultWarehouseId(companyId, data.finishedGoodsWarehouseId)) || source;
  if (data.wipWarehouseId) {
    data.wipWarehouseId = await defaultWarehouseId(companyId, data.wipWarehouseId);
  }
  if (!data.locationId) data.locationId = data.sourceWarehouseId;
  if (data.plannedQuantity != null && data.remainingQuantity == null) {
    data.remainingQuantity = Number(data.plannedQuantity) || 0;
  }
  return data;
}

async function create(resource, req, body = {}) {
  const def = definition(resource);
  if (def.singleton) return updateSingleton(def, req, body);
  const companyId = req.user.companyId;
  const client = modelClient(def);
  const { data, childPayload } = await validateAndBuild(def, body, companyId, null);

  if (resource === 'work-order') {
    await applyWorkOrderDefaults(data, companyId);
  }

  if (def.numberField && modelHasColumn(def.model, def.numberField) && !data[def.numberField]) {
    data[def.numberField] = await nextNumber(
      client,
      def.numberField,
      def.numberPrefix || 'DOC',
      companyId,
      { resource, documentType: def.numberDocumentType }
    );
  }
  if (def.statuses && data.status === undefined && modelHasColumn(def.model, 'status')) {
    data.status = def.statuses[0];
  }
  data.companyId = companyId;
  if (modelHasColumn(def.model, 'createdBy')) data.createdBy = userIdOf(req) || undefined;
  if (modelHasColumn(def.model, 'inspectorUserId') && !data.inspectorUserId) {
    data.inspectorUserId = userIdOf(req) || undefined;
  }

  for (const key of Object.keys(data)) {
    if (key === 'companyId') continue;
    if (!modelHasColumn(def.model, key)) delete data[key];
  }

  const createData = { ...data };
  for (const [tableName, rows] of Object.entries(childPayload)) {
    createData[tableName] = { create: rows };
  }

  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      const row = await tx[def.model].create({
        data: createData,
        include: def.include || undefined
      });
      if (resource === 'quality-inspection' && row.workOrderId) {
        await linkQualityInspectionToJobCard(tx, {
          companyId,
          workOrderId: row.workOrderId,
          inspectionNumber: row.inspectionNumber,
          id: row.id
        });
      }
      return row;
    });
  } catch (error) {
    if (error?.code === 'P2002') throw new HttpError(400, 'A record with this name already exists');
    throw error;
  }
  const [row] = await decorate(def, [created], companyId);
  return row;
}

async function updateSingleton(def, req, body = {}) {
  const companyId = req.user.companyId;
  const client = modelClient(def);
  let row = await client.findFirst({ where: { companyId } });
  if (!row) row = await client.create({ data: { companyId, settings: {} } });
  const current = row.settings && typeof row.settings === 'object' ? { ...row.settings } : {};
  for (const field of def.fields || []) {
    if (!Object.prototype.hasOwnProperty.call(body || {}, field.n)) continue;
    current[field.n] = coerce(field, body[field.n]);
  }
  const updated = await client.update({ where: { id: row.id }, data: { settings: current } });
  return { id: updated.id, companyId, ...current };
}

async function update(resource, id, req, body = {}) {
  const def = definition(resource);
  if (def.singleton) return updateSingleton(def, req, body);
  const companyId = req.user.companyId;
  const client = modelClient(def);
  const existing = await client.findFirst({ where: { id: String(id), companyId } });
  if (!existing) throw new HttpError(404, `${def.doctype} not found`);

  const { data, childPayload } = await validateAndBuild(def, { ...existing, ...body }, companyId, id);
  if (modelHasColumn(def.model, 'updatedBy')) data.updatedBy = userIdOf(req) || undefined;
  delete data.companyId;
  delete data.createdBy;
  if (def.numberField) delete data[def.numberField];

  // Status transitions for Job Cards / Work Orders must go through actions (gates apply there).
  if (resource === 'job-card' && data.status && data.status !== existing.status) {
    delete data.status;
  }
  if (resource === 'job-card' && ['Completed', 'Cancelled'].includes(existing.status)) {
    const logsChanged = JSON.stringify(body.timeLogs || existing.timeLogs) !== JSON.stringify(existing.timeLogs);
    if (logsChanged && !String(body.costCorrectionReason || '').trim()) {
      throw new HttpError(400, 'A correction reason is required to change completed Job Card time');
    }
    if (logsChanged) {
      data.costCorrectionReason = String(body.costCorrectionReason).trim();
      const history = Array.isArray(existing.costCorrectionHistory) ? existing.costCorrectionHistory : [];
      data.costCorrectionHistory = [
        ...history,
        {
          at: new Date().toISOString(),
          by: userIdOf(req),
          reason: data.costCorrectionReason,
          previousTimeLogs: existing.timeLogs
        }
      ];
    }
  }

  // Drop keys Prisma rejects (e.g. BOM-only rollups accidentally attached to Job Card).
  for (const key of Object.keys(data)) {
    if (!modelHasColumn(def.model, key)) delete data[key];
  }

  await prisma.$transaction(async (tx) => {
    const txClient = tx[def.model];
    await txClient.update({ where: { id: existing.id }, data });
    for (const [tableName, rows] of Object.entries(childPayload)) {
      const child = def.children[tableName];
      const childClient = tx[child.model];
      await childClient.deleteMany({ where: { [child.foreignKey]: existing.id } });
      if (rows.length) {
        await childClient.createMany({
          data: rows.map((row) => ({ ...row, id: randomUUID(), [child.foreignKey]: existing.id }))
        });
      }
    }
    // Keep Job Card.qualityInspection in sync whenever QI is linked to a JC.
    if (resource === 'quality-inspection') {
      const jcId = data.workOrderId || existing.workOrderId;
      await linkQualityInspectionToJobCard(tx, {
        companyId,
        workOrderId: jcId,
        inspectionNumber: existing.inspectionNumber || data.inspectionNumber,
        id: existing.id
      });
    }
  });

  return get(resource, id, req).then((r) => r.row);
}

async function remove(resource, id, req) {
  const def = definition(resource);
  if (def.singleton) throw new HttpError(400, 'Settings cannot be deleted');
  const companyId = req.user.companyId;
  const client = modelClient(def);
  const existing = await client.findFirst({ where: { id: String(id), companyId } });
  if (!existing) throw new HttpError(404, `${def.doctype} not found`);
  await client.delete({ where: { id: existing.id } });
  return { id: existing.id };
}

function invokeMfgHandler(handler, req, params = {}, body = {}) {
  return new Promise((resolve, reject) => {
    const fakeReq = {
      ...req,
      params: { ...(req.params || {}), ...params },
      body: body || {},
      query: req.query || {},
      mfg: {
        companyId: req.user?.companyId,
        userId: userIdOf(req)
      }
    };
    const fakeRes = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        if (this.statusCode >= 400 || payload?.success === false) {
          reject(new HttpError(this.statusCode || 400, payload?.message || 'Action failed'));
        } else {
          resolve(payload?.data);
        }
        return this;
      }
    };
    Promise.resolve(handler(fakeReq, fakeRes)).catch(reject);
  });
}

async function runWorkOrderFactoryAction(id, key, req, body = {}) {
  // Lazy require avoids circular load with manufacturingController.
  const mfg = require('../controllers/manufacturingController');
  const map = {
    release: mfg.releaseOrder,
    start: mfg.startOrder,
    pause: mfg.pauseOrder,
    resume: mfg.resumeOrder,
    complete: mfg.completeOrder,
    close: mfg.closeOrder,
    cancel: mfg.cancelOrder
  };
  const handler = map[key];
  if (!handler) throw new HttpError(400, `Work Order has no action "${key}"`);
  await invokeMfgHandler(handler, req, { id: String(id) }, body);
  return get('work-order', id, req).then((r) => r.row);
}

async function runWorkOrderButton(id, key, req, body = {}) {
  const mfg = require('../controllers/manufacturingController');
  if (key === 'issue-materials') {
    await invokeMfgHandler(mfg.issueMaterials, req, { id: String(id) }, body || {});
    return get('work-order', id, req).then((r) => r.row);
  }
  throw new HttpError(400, `Work Order has no button "${key}"`);
}

async function runAction(resource, id, key, req, body = {}) {
  const def = definition(resource);
  const companyId = req.user.companyId;
  const client = modelClient(def);
  const row = await client.findFirst({ where: { id: String(id), companyId } });
  if (!row) throw new HttpError(404, `${def.doctype} not found`);
  const action = (def.actions || []).find((a) => a.key === key);
  if (!action) throw new HttpError(400, `${def.doctype} has no "${key}" action`);
  if (!(action.from || []).includes(row.status)) {
    throw new HttpError(400, `"${key}" is not allowed while the document is ${row.status}`);
  }

  // Work Orders must reserve materials, create job cards, and post stock —
  // not only flip status labels.
  if (resource === 'work-order') {
    return runWorkOrderFactoryAction(id, key, req, body);
  }

  const patch = { status: action.to };
  if (modelHasColumn(def.model, 'updatedBy')) patch.updatedBy = userIdOf(req) || undefined;
  if (action.key === 'start' && modelHasColumn(def.model, 'actualStartDate') && !row.actualStartDate) {
    patch.actualStartDate = new Date();
  }
  if (action.key === 'start' && modelHasColumn(def.model, 'startTime') && !row.startTime) {
    patch.startTime = new Date();
  }
  if (action.key === 'complete' && modelHasColumn(def.model, 'actualEndDate')) {
    patch.actualEndDate = new Date();
  }
  if (action.key === 'complete' && modelHasColumn(def.model, 'endTime')) {
    patch.endTime = new Date();
  }

  // Job Card Complete must post production qty + a time log (status-only was leaving 0/20).
  if (resource === 'job-card' && action.key === 'complete') {
    let needsQi = Boolean(row.qualityInspectionTemplate);
    if (!needsQi && row.productionOrderId) {
      const po = await prisma.manufacturingProductionOrder.findFirst({
        where: { id: row.productionOrderId, companyId },
        select: {
          bom: { select: { inspectionRequired: true, qualityInspectionTemplate: true } }
        }
      });
      needsQi = Boolean(
        po?.bom?.inspectionRequired || po?.bom?.qualityInspectionTemplate
      );
    }
    if (needsQi) {
      let passed = false;
      if (row.qualityInspection) {
        const linked = await prisma.manufacturingQualityInspection.findFirst({
          where: { id: String(row.qualityInspection), companyId },
          select: { result: true }
        });
        passed = String(linked?.result || '') === 'Passed';
      }
      if (!passed) {
        const qi = await prisma.manufacturingQualityInspection.findFirst({
          where: {
            companyId,
            result: 'Passed',
            OR: [
              { workOrderId: row.id },
              ...(row.productionOrderId ? [{ productionOrderId: row.productionOrderId }] : [])
            ]
          },
          select: { id: true }
        });
        passed = Boolean(qi);
      }
      if (!passed) {
        throw new HttpError(
          400,
          'Quality Inspection must Pass before completing this Job Card. Create and pass an inspection first.'
        );
      }
    }

    const planned = Number(row.plannedQuantity || 0);
    const completed = Number(
      body?.completedQuantity ?? body?.goodQuantity ?? body?.manufacturedQty ?? planned
    );
    const qty = Number.isFinite(completed) && completed > 0 ? completed : planned;
    patch.completedQuantity = qty;
    patch.manufacturedQty = qty;
    patch.pendingQty = Math.max(0, planned - qty);
    const start = row.startTime ? new Date(row.startTime) : new Date();
    const end = new Date();
    if (!row.startTime) patch.startTime = start;
    patch.endTime = end;
    const mins = Math.max(0, (end.getTime() - start.getTime()) / 60000);
    const prevLogs = Array.isArray(row.timeLogs) ? row.timeLogs : [];
    const minsRounded = Math.round(mins * 100) / 100;
    patch.timeLogs = prevLogs.length
      ? prevLogs
      : [
          {
            fromTime: start.toISOString(),
            toTime: end.toISOString(),
            timeInMins: minsRounded,
            completedQty: qty
          }
        ];
    patch.totalTimeInMins = prevLogs.length
      ? Math.round(Number(row.totalTimeInMins || 0) * 100) / 100
      : Math.round((Number(row.totalTimeInMins || 0) + mins) * 100) / 100;
  }
  if (resource === 'job-card' && action.key === 'start') {
    const planned = Number(row.plannedQuantity || 0);
    if (!(Number(row.pendingQty) > 0) && planned > 0) patch.pendingQty = planned;
  }

  const updated = await client.update({ where: { id: row.id }, data: patch, include: def.include || undefined });
  if (resource === 'job-card' && (action.key === 'complete' || action.key === 'cancel') && updated.productionOrderId) {
    const costing = require('./mfgCostingService');
    await prisma.$transaction(async (tx) => {
      if (action.key === 'cancel') {
        await costing.absorbCurrentCosts(tx, companyId, userIdOf(req), updated.productionOrderId);
        await costing.trueUpReceivedGoods(tx, companyId, userIdOf(req), updated.productionOrderId);
      } else {
        await costing.absorbCurrentCosts(tx, companyId, userIdOf(req), updated.productionOrderId);
        await costing.trueUpReceivedGoods(tx, companyId, userIdOf(req), updated.productionOrderId);
      }
    });
  }
  const [decorated] = await decorate(def, [updated], companyId);
  return decorated;
}

async function runButton(resource, id, key, req, body = {}) {
  if (resource === 'work-order') {
    return runWorkOrderButton(id, key, req, body);
  }
  if (resource === 'bom' && key === 'update-cost') {
    const companyId = req.user.companyId;
    const existing = await prisma.manufacturingBOM.findFirst({
      where: { id: String(id), companyId },
      include: { components: true }
    });
    if (!existing) throw new HttpError(404, 'BOM not found');
    const costed = await applyBomCosting(existing, existing.components || [], companyId, { refreshRates: true });
    await prisma.$transaction(async (tx) => {
      await tx.manufacturingBOM.update({
        where: { id: existing.id },
        data: {
          uom: costed.uom || existing.uom,
          operations: costed.operations,
          secondaryItems: costed.secondaryItems,
          rawMaterialCost: costed.rawMaterialCost,
          operatingCost: costed.operatingCost,
          labourCost: costed.labourCost,
          machineCost: costed.machineCost,
          overheadCost: costed.overheadCost,
          secondaryItemsCost: costed.secondaryItemsCost,
          totalEstimatedCost: costed.totalEstimatedCost,
          costAllocationPer: costed.costAllocationPer,
          costAllocation: costed.costAllocation,
          processLossQty: costed.processLossQty,
          explodedItems: costed.explodedItems,
          updatedBy: userIdOf(req) || undefined
        }
      });
      for (const component of costed.components) {
        if (!component.id) continue;
        await tx.manufacturingBOMComponent.update({
          where: { id: component.id },
          data: {
            componentName: component.componentName,
            unitOfMeasure: component.unitOfMeasure,
            rate: component.rate,
            estimatedCost: component.estimatedCost
          }
        });
      }
    });
    return get('bom', id, req).then((result) => result.row);
  }
  throw new HttpError(400, 'No buttons configured');
}

async function counts(resources, req) {
  const companyId = req.user.companyId;
  const out = {};
  await Promise.all(
    resources.map(async (resource) => {
      const def = registry[resource];
      if (!def?.model || def.available === false) {
        out[resource] = null;
        return;
      }
      try {
        if (def.singleton) {
          out[resource] = 1;
          return;
        }
        out[resource] = await prisma[def.model].count({ where: { companyId } });
      } catch {
        out[resource] = null;
      }
    })
  );
  return out;
}

module.exports = {
  HttpError,
  registry,
  definition,
  descriptorOf,
  descriptors,
  options,
  list,
  get,
  runButton,
  create,
  update,
  remove,
  runAction,
  counts
};
