'use strict';

const prisma = require('../prisma/client');
const {
  requireCompany,
  userIdOf,
  paginationParams,
  paginationMeta,
  toDate,
  toNum,
  emptyToNull,
  addDays,
  isoWeek
} = require('../utils/manufacturingAccess');
const workflow = require('../utils/manufacturingWorkflow');
const productionCapacity = require('../services/productionCapacityService');

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function ok(res, data, extra = {}) {
  return res.json({ success: true, data, ...extra });
}

function hasMfg() {
  return Boolean(prisma?.manufacturingBOM && prisma?.manufacturingProductionOrder);
}

function requireMfg(res) {
  if (hasMfg()) return true;
  fail(
    res,
    503,
    'Manufacturing tables are not available yet. Run the manufacturing Prisma migration and regenerate the client.'
  );
  return false;
}

function searchOr(fields, search) {
  const q = String(search || '').trim();
  if (!q || !fields.length) return {};
  return { OR: fields.map((field) => ({ [field]: { contains: q, mode: 'insensitive' } })) };
}

const {
  allocateManufacturingNumber
} = require('../services/documentNumberingService');

async function nextNumber(delegate, field, prefix, companyId, opts = {}) {
  try {
    return await allocateManufacturingNumber(companyId, {
      resource: opts.resource,
      documentType: opts.documentType,
      prefix,
      tx: opts.tx,
      manualNumber: opts.manualNumber
    });
  } catch (err) {
    const tag = String(companyId || '').replace(/-/g, '').slice(0, 6).toUpperCase() || 'CO';
    const stem = `${prefix}-${tag}-`;
    const count = await delegate.count({ where: { companyId } });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const candidate = `${stem}${String(count + 1 + attempt).padStart(4, '0')}`;
      const exists = await delegate.findFirst({
        where: { [field]: candidate },
        select: { id: true }
      });
      if (!exists) return candidate;
    }
    return `${stem}${Date.now().toString().slice(-8)}`;
  }
}

async function findProduct(companyId, productId) {
  if (!productId) return null;
  return prisma.product.findFirst({
    where: { id: productId, companyId },
    select: { id: true, name: true, sku: true, costPrice: true, stockUnitName: true, isBatchManaged: true }
  });
}

async function requireProduct(companyId, productId) {
  const product = await findProduct(companyId, productId);
  if (!product) {
    const err = new Error('Product not found');
    err.status = 400;
    throw err;
  }
  return product;
}

async function mapBomComponents(companyId, list, bomQuantity = 1) {
  const items = Array.isArray(list) ? list : [];
  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i] || {};
    const product = await requireProduct(companyId, item.componentId || item.productId || item.id);
    const quantity = toNum(item.quantity, 1);
    if (quantity < 0) {
      const err = new Error(`${product.name}: quantity cannot be negative`);
      err.status = 400;
      throw err;
    }
    const unitOfMeasure = String(item.unitOfMeasure || product.stockUnitName || '').trim();
    if (!unitOfMeasure) {
      const err = new Error(`${product.name}: unit of measure is required`);
      err.status = 400;
      throw err;
    }
    workflow.assertComponentDamage({
      ...item,
      componentName: product.name,
      quantity,
      unitOfMeasure
    });
    const damage = workflow.normalizeDamageFields(item);
    const workCenterId = emptyToNull(item.workCenterId);
    if (workCenterId) {
      const wc = await prisma.manufacturingWorkCenter.findFirst({
        where: { id: workCenterId, companyId },
        select: { id: true }
      });
      if (!wc) {
        const err = new Error(`Work center not found for component ${product.name}`);
        err.status = 400;
        throw err;
      }
    }
    out.push({
      componentId: product.id,
      componentName: product.name,
      quantity,
      unitOfMeasure,
      scrapPercentage: damage.scrapPercentage,
      expectedDamageMode: damage.expectedDamageMode,
      expectedDamageQty: damage.expectedDamageQty,
      substituteMaterial: emptyToNull(item.substituteMaterial || item.substitute),
      operationSequence: item.operationSequence != null && item.operationSequence !== '' ? toNum(item.operationSequence) : null,
      workCenterId,
      estimatedCost: (() => {
        const raw = item.estimatedCost;
        if (raw === undefined || raw === null || raw === '') {
          const total = workflow.componentRequirement(
            { quantity, ...damage, unitOfMeasure },
            bomQuantity,
            bomQuantity
          ).totalQuantity;
          return Number(product.costPrice || 0) * total;
        }
        const n = Number(raw);
        // Form often sends 0 when Est. cost left blank — fall back to product cost.
        if (!Number.isFinite(n) || n <= 0) {
          const total = workflow.componentRequirement(
            { quantity, ...damage, unitOfMeasure },
            bomQuantity,
            bomQuantity
          ).totalQuantity;
          return Number(product.costPrice || 0) * total;
        }
        return n;
      })(),
      sequence: toNum(item.sequence, i + 1),
      notes: emptyToNull(item.notes)
    });
  }
  return out;
}

async function mapRoutingOperations(companyId, list) {
  const items = Array.isArray(list) ? list : [];
  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i] || {};
    const name = emptyToNull(item.operationName || item.name);
    const workCenterId = emptyToNull(item.workCenterId);
    if (!name) continue;
    if (!workCenterId) {
      const err = new Error(`Work center is required for operation "${name}"`);
      err.status = 400;
      throw err;
    }
    const wc = await prisma.manufacturingWorkCenter.findFirst({
      where: { id: workCenterId, companyId },
      select: { id: true, costPerHour: true }
    });
    if (!wc) {
      const err = new Error(`Work center not found for operation "${name}"`);
      err.status = 400;
      throw err;
    }
    let machineId = emptyToNull(item.machineId);
    if (machineId) {
      const machine = await prisma.manufacturingMachine.findFirst({
        where: { id: machineId, companyId },
        select: { id: true }
      });
      if (!machine) machineId = null;
    }
    const setupTime = toNum(item.setupTime);
    const runTime = toNum(item.runTime);
    const laborRequirement = toNum(item.laborRequirement, 1);
    const estimatedCost = toNum(
      item.estimatedCost,
      ((setupTime + runTime) / 60) * Number(wc.costPerHour || 0) * (laborRequirement || 1)
    );
    out.push({
      operationName: name,
      sequence: toNum(item.sequence, i + 1),
      workCenterId: wc.id,
      machineId,
      description: emptyToNull(item.description || item.instructions),
      setupTime,
      runTime,
      queueTime: toNum(item.queueTime),
      laborRequirement,
      machineRequirement: Boolean(item.machineRequirement || machineId),
      inspectionRequired: Boolean(item.inspectionRequired || item.qualityCheckpoint),
      estimatedCost,
      notes: emptyToNull(item.notes || item.requiredTools)
    });
  }
  return out;
}

async function firstEmployeeId(companyId) {
  const emp = await prisma.hrEmployee?.findFirst?.({
    where: { companyId },
    select: { id: true }
  });
  return emp?.id || null;
}

async function firstLocationId(companyId, preferred) {
  if (preferred) {
    const loc = await prisma.location.findFirst({
      where: { id: preferred, companyId },
      select: { id: true }
    });
    if (loc) return loc.id;
  }
  const loc = await prisma.location.findFirst({
    where: { companyId },
    select: { id: true }
  });
  return loc?.id || null;
}

async function resolveCreateSourceWarehouseId(companyId, body, ctx) {
  const fromBody = emptyToNull(body.sourceWarehouseId);
  if (fromBody) return fromBody;
  const settings = await workflow.companySettings(prisma, companyId);
  const fromSettings = emptyToNull(settings.sourceWarehouseId);
  if (fromSettings) return fromSettings;
  const fromLocation = emptyToNull(ctx.locationId);
  if (fromLocation) return fromLocation;
  const err = new Error('Source warehouse is required');
  err.status = 400;
  throw err;
}

async function stockMap(companyId, locationId, options = {}) {
  if (options.requireWarehouse && !locationId) {
    const err = new Error(workflow.SOURCE_WAREHOUSE_REQUIRED);
    err.status = 400;
    throw err;
  }
  const where = { companyId };
  if (locationId) where.locationId = locationId;
  const rows = await prisma.productStock.findMany({ where });
  const map = new Map();
  rows.forEach((row) => {
    const prev = map.get(row.productId) || { available: 0, reserved: 0, current: 0 };
    prev.available += Number(row.availableStock || 0);
    prev.reserved += Number(row.reservedStock || 0);
    prev.current += Number(row.currentStock || 0);
    map.set(row.productId, prev);
  });
  return map;
}

function wrap(handler) {
  return async (req, res) => {
    try {
      if (!requireMfg(res)) return;
      const companyId = requireCompany(req, res);
      if (!companyId) return;
      req.mfg = { companyId, userId: userIdOf(req) };
      await handler(req, res);
    } catch (error) {
      const status = error.status || error.statusCode || 500;
      if (error.code === 'P2021' || /does not exist/i.test(error.message || '')) {
        return fail(
          res,
          503,
          'Manufacturing tables are not migrated yet. Run the manufacturing Prisma migration.'
        );
      }
      console.error('[manufacturing]', error);
      return fail(res, status, error.message || 'Manufacturing request failed');
    }
  };
}

const RESOURCES = {
  boms: {
    model: 'manufacturingBOM',
    search: ['bomNumber', 'productName', 'version'],
    include: { components: { include: { workCenter: { select: { id: true, name: true } } } }, product: { select: { id: true, name: true, sku: true } } },
    numberField: 'bomNumber',
    prefix: 'BOM',
    hasLocation: true,
    locationSoft: true,
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId);
      const components = await mapBomComponents(ctx.companyId, body.components, toNum(body.quantity, 1));
      const totalEstimatedCost = components.reduce((s, c) => s + Number(c.estimatedCost || 0), 0);
      return {
        bomNumber: emptyToNull(body.bomNumber) || (await nextNumber(prisma.manufacturingBOM, 'bomNumber', 'BOM', ctx.companyId)),
        productId: product.id,
        productName: product.name,
        version: body.version || '1.0',
        status: body.status || 'Draft',
        effectiveFrom: toDate(body.effectiveFrom, new Date()),
        effectiveTo: toDate(body.effectiveTo),
        description: emptyToNull(body.description) || emptyToNull(body.name),
        notes: emptyToNull(body.notes),
        totalEstimatedCost: toNum(body.totalEstimatedCost, totalEstimatedCost),
        locationId: emptyToNull(body.locationId) || ctx.locationId,
        components: { create: components }
      };
    }
  },
  routings: {
    model: 'manufacturingRouting',
    search: ['routingNumber', 'productName'],
    include: { operations: { include: { workCenter: true, machine: true } }, product: { select: { id: true, name: true, sku: true } } },
    numberField: 'routingNumber',
    prefix: 'RT',
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId);
      const operations = await mapRoutingOperations(ctx.companyId, body.operations);
      const totalEstimatedTime = operations.reduce(
        (s, o) => s + Number(o.setupTime || 0) + Number(o.runTime || 0) + Number(o.queueTime || 0),
        0
      );
      const totalEstimatedCost = operations.reduce((s, o) => s + Number(o.estimatedCost || 0), 0);
      return {
        routingNumber: emptyToNull(body.routingNumber) || (await nextNumber(prisma.manufacturingRouting, 'routingNumber', 'RT', ctx.companyId)),
        productId: product.id,
        productName: product.name,
        version: body.version || '1.0',
        status: body.status === 'Inactive' ? 'Obsolete' : (body.status || 'Draft'),
        description: emptyToNull(body.description) || emptyToNull(body.name),
        notes: emptyToNull(body.notes),
        totalEstimatedTime: toNum(body.totalEstimatedTime, totalEstimatedTime),
        totalEstimatedCost: toNum(body.totalEstimatedCost, totalEstimatedCost),
        operations: { create: operations }
      };
    }
  },
  'work-centers': {
    model: 'manufacturingWorkCenter',
    search: ['workCenterCode', 'name', 'department'],
    numberField: 'workCenterCode',
    prefix: 'WC',
    hasLocation: true,
    async toCreate(body, ctx) {
      return {
        workCenterCode: emptyToNull(body.workCenterCode) || emptyToNull(body.code) || (await nextNumber(prisma.manufacturingWorkCenter, 'workCenterCode', 'WC', ctx.companyId)),
        name: body.name,
        department: emptyToNull(body.department),
        locationId: emptyToNull(body.locationId) || ctx.locationId,
        factory: emptyToNull(body.factory) || emptyToNull(body.factoryId),
        capacity: toNum(body.capacity),
        workingHours: typeof body.workingHours === 'object' ? body.workingHours : null,
        shift: emptyToNull(body.shift),
        efficiency: toNum(body.efficiency, 100),
        costPerHour: toNum(body.costPerHour),
        status: body.status || 'Active',
        description: emptyToNull(body.description),
        notes: emptyToNull(body.notes)
      };
    }
  },
  machines: {
    model: 'manufacturingMachine',
    search: ['machineCode', 'name', 'serialNumber', 'model'],
    include: { workCenter: { select: { id: true, name: true, workCenterCode: true } } },
    numberField: 'machineCode',
    prefix: 'MC',
    hasLocation: true,
    async toCreate(body, ctx) {
      return {
        machineCode: emptyToNull(body.machineCode) || emptyToNull(body.code) || (await nextNumber(prisma.manufacturingMachine, 'machineCode', 'MC', ctx.companyId)),
        name: body.name || body.machineName,
        serialNumber: emptyToNull(body.serialNumber),
        model: emptyToNull(body.model),
        manufacturer: emptyToNull(body.manufacturer),
        workCenterId: emptyToNull(body.workCenterId),
        locationId: emptyToNull(body.locationId) || ctx.locationId,
        purchaseDate: toDate(body.purchaseDate),
        installationDate: toDate(body.installationDate),
        currentStatus: body.currentStatus || body.status || 'Idle',
        hourlyOperatingCost: toNum(body.hourlyOperatingCost || body.hourlyCost),
        capacity: toNum(body.capacity),
        efficiency: toNum(body.efficiency, 100),
        description: emptyToNull(body.description),
        notes: emptyToNull(body.notes)
      };
    }
  },
  'production-orders': {
    model: 'manufacturingProductionOrder',
    search: ['orderNumber', 'productName'],
    include: {
      product: { select: { id: true, name: true, sku: true } },
      bom: { select: { id: true, bomNumber: true, version: true } },
      routing: { select: { id: true, routingNumber: true } }
    },
    numberField: 'orderNumber',
    prefix: 'MO',
    hasLocation: true,
    locationSoft: true,
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId);
      const planned = toNum(body.plannedQuantity, 1);
      const startDate = toDate(body.startDate, new Date());
      const dueDate = toDate(body.dueDate, addDays(startDate, 7));
      const priority = body.priority === 'Medium' ? 'Normal' : (body.priority || 'Normal');
      let bomId = emptyToNull(body.bomId);
      let routingId = emptyToNull(body.routingId);
      let bomVersion = emptyToNull(body.bomVersion);
      if (!bomId) {
        const bom = await prisma.manufacturingBOM.findFirst({
          where: { companyId: ctx.companyId, productId: product.id, status: 'Active' },
          orderBy: { updatedAt: 'desc' }
        });
        if (bom) {
          bomId = bom.id;
          bomVersion = bom.version;
        }
      }
      if (!routingId) {
        const routing = await prisma.manufacturingRouting.findFirst({
          where: { companyId: ctx.companyId, productId: product.id, status: 'Active' },
          orderBy: { updatedAt: 'desc' }
        });
        if (routing) routingId = routing.id;
      }
      return {
        orderNumber: emptyToNull(body.orderNumber) || (await nextNumber(prisma.manufacturingProductionOrder, 'orderNumber', 'MO', ctx.companyId)),
        productId: product.id,
        productName: product.name,
        bomId,
        bomVersion,
        routingId,
        plannedQuantity: planned,
        producedQuantity: 0,
        scrapQuantity: 0,
        reworkQuantity: 0,
        remainingQuantity: planned,
        startDate,
        dueDate,
        sourceWarehouseId: await resolveCreateSourceWarehouseId(ctx.companyId, body, ctx),
        wipWarehouseId: emptyToNull(body.wipWarehouseId),
        finishedGoodsWarehouseId: emptyToNull(body.finishedGoodsWarehouseId),
        priority,
        status: 'Draft',
        progress: 0,
        demandType: emptyToNull(body.demandType) || emptyToNull(body.description),
        salesOrderReference: emptyToNull(body.salesOrderReference || body.salesOrderId),
        batchNumber: emptyToNull(body.batchNumber),
        description: emptyToNull(body.description) || emptyToNull(body.demandType),
        notes: emptyToNull(body.notes),
        locationId: emptyToNull(body.locationId) || ctx.locationId
      };
    }
  },
  'work-orders': {
    model: 'manufacturingWorkOrder',
    search: ['workOrderNumber', 'operationName'],
    include: {
      productionOrder: { select: { id: true, orderNumber: true, productName: true } },
      workCenter: { select: { id: true, name: true, workCenterCode: true } },
      machine: { select: { id: true, name: true, machineCode: true } }
    },
    numberField: 'workOrderNumber',
    prefix: 'WO',
    async toCreate(body, ctx) {
      const productionOrderId = body.productionOrderId;
      const order = await prisma.manufacturingProductionOrder.findFirst({
        where: { id: productionOrderId, companyId: ctx.companyId }
      });
      if (!order) {
        const err = new Error('Production order not found');
        err.status = 400;
        throw err;
      }
      const workCenterId = emptyToNull(body.workCenterId);
      if (!workCenterId) {
        const err = new Error('Work center is required');
        err.status = 400;
        throw err;
      }
      return {
        workOrderNumber: emptyToNull(body.workOrderNumber) || (await nextNumber(prisma.manufacturingWorkOrder, 'workOrderNumber', 'WO', ctx.companyId)),
        productionOrderId,
        operationName: body.operationName || body.operationId || 'Operation',
        sequence: toNum(body.sequence, 1),
        workCenterId,
        machineId: emptyToNull(body.machineId),
        employeeId: emptyToNull(body.employeeId),
        plannedQuantity: toNum(body.plannedQuantity, order.plannedQuantity),
        completedQuantity: toNum(body.completedQuantity),
        rejectedQuantity: toNum(body.rejectedQuantity),
        scrapQuantity: toNum(body.scrapQuantity),
        status: body.status === 'InProgress' ? 'In Progress' : (body.status || 'Pending'),
        notes: emptyToNull(body.notes)
      };
    }
  },
  'material-reservations': {
    model: 'manufacturingMaterialReservation',
    search: ['reservationNumber', 'componentName'],
    include: {
      productionOrder: { select: { id: true, orderNumber: true } },
      component: { select: { id: true, name: true, sku: true } }
    },
    numberField: 'reservationNumber',
    prefix: 'RES',
    hasLocation: true,
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.componentId || body.productId);
      const required = toNum(body.requiredQuantity || body.requiredQty);
      const reserved = toNum(body.reservedQuantity || body.reservedQty);
      const available = toNum(body.availableQuantity || body.availableQty, reserved);
      return {
        reservationNumber: emptyToNull(body.reservationNumber) || (await nextNumber(prisma.manufacturingMaterialReservation, 'reservationNumber', 'RES', ctx.companyId)),
        productionOrderId: body.productionOrderId,
        componentId: product.id,
        componentName: product.name,
        requiredQuantity: required,
        availableQuantity: available,
        reservedQuantity: reserved,
        shortageQuantity: Math.max(0, required - reserved),
        locationId: emptyToNull(body.locationId) || ctx.locationId,
        status: body.status || (reserved >= required ? 'Reserved' : reserved > 0 ? 'PartiallyReserved' : 'Pending'),
        notes: emptyToNull(body.notes)
      };
    }
  },
  'material-issues': {
    model: 'manufacturingMaterialIssue',
    search: ['issueNumber', 'componentName'],
    include: {
      productionOrder: { select: { id: true, orderNumber: true } },
      component: { select: { id: true, name: true, sku: true } }
    },
    numberField: 'issueNumber',
    prefix: 'ISS',
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.componentId || body.productId);
      const fromLocationId = emptyToNull(body.fromLocationId) || emptyToNull(body.warehouseId) || ctx.locationId || (await firstLocationId(ctx.companyId));
      const toLocationId = emptyToNull(body.toLocationId) || fromLocationId;
      if (!fromLocationId || !toLocationId) {
        const err = new Error('Warehouse / location is required to issue material');
        err.status = 400;
        throw err;
      }
      return {
        issueNumber: emptyToNull(body.issueNumber) || (await nextNumber(prisma.manufacturingMaterialIssue, 'issueNumber', 'ISS', ctx.companyId)),
        reservationId: emptyToNull(body.reservationId),
        productionOrderId: body.productionOrderId,
        componentId: product.id,
        componentName: product.name,
        issuedQuantity: toNum(body.issuedQuantity || body.quantity),
        unitOfMeasure: body.unitOfMeasure || 'pcs',
        fromLocationId,
        toLocationId,
        issueDate: toDate(body.issueDate, new Date()),
        status: body.status || 'Issued',
        batchNumber: emptyToNull(body.batchNumber),
        notes: emptyToNull(body.notes)
      };
    }
  },
  'material-consumption': {
    model: 'manufacturingMaterialConsumption',
    search: ['componentName'],
    include: {
      productionOrder: { select: { id: true, orderNumber: true } },
      component: { select: { id: true, name: true } }
    },
    readOnly: false,
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.componentId || body.productId);
      return {
        materialIssueId: body.materialIssueId,
        productionOrderId: body.productionOrderId,
        componentId: product.id,
        componentName: product.name,
        requiredQuantity: toNum(body.requiredQuantity || body.requiredQty),
        consumedQuantity: toNum(body.consumedQuantity || body.quantity),
        varianceQuantity: toNum(body.varianceQuantity),
        unitOfMeasure: body.unitOfMeasure || 'pcs',
        consumptionDate: toDate(body.consumptionDate, new Date()),
        workOrderId: emptyToNull(body.workOrderId),
        notes: emptyToNull(body.notes)
      };
    }
  },
  wip: {
    model: 'manufacturingWIP',
    search: ['productName', 'currentOperation'],
    hasLocation: true,
    include: {
      productionOrder: { select: { id: true, orderNumber: true } },
      workCenter: { select: { id: true, name: true } }
    },
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId);
      return {
        productionOrderId: body.productionOrderId,
        productId: product.id,
        productName: product.name,
        quantity: toNum(body.quantity),
        currentOperation: emptyToNull(body.currentOperation),
        workCenterId: emptyToNull(body.workCenterId),
        locationId: emptyToNull(body.locationId) || ctx.locationId,
        startTime: toDate(body.startTime, new Date()),
        expectedCompletion: toDate(body.expectedCompletion),
        status: body.status || 'InProgress',
        notes: emptyToNull(body.notes)
      };
    }
  },
  scrap: {
    model: 'manufacturingScrap',
    search: ['scrapNumber', 'productName', 'materialName', 'reason'],
    include: {
      productionOrder: { select: { id: true, orderNumber: true } },
      workCenter: { select: { id: true, name: true } }
    },
    numberField: 'scrapNumber',
    prefix: 'SCR',
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId || body.materialId);
      return {
        scrapNumber: emptyToNull(body.scrapNumber) || (await nextNumber(prisma.manufacturingScrap, 'scrapNumber', 'SCR', ctx.companyId)),
        productionOrderId: body.productionOrderId,
        workOrderId: emptyToNull(body.workOrderId),
        productId: product.id,
        productName: product.name,
        materialId: emptyToNull(body.materialId) || product.id,
        materialName: emptyToNull(body.materialName) || product.name,
        quantity: toNum(body.quantity),
        unitOfMeasure: body.unitOfMeasure || 'pcs',
        reason: emptyToNull(body.reason),
        workCenterId: emptyToNull(body.workCenterId),
        machineId: emptyToNull(body.machineId),
        operatorId: emptyToNull(body.operatorId),
        scrapDate: toDate(body.scrapDate, new Date()),
        cost: toNum(body.cost),
        recoverable: Boolean(body.recoverable),
        notes: emptyToNull(body.notes)
      };
    }
  },
  'by-products': {
    model: 'manufacturingByProduct',
    search: ['productName'],
    hasLocation: true,
    include: {
      productionOrder: { select: { id: true, orderNumber: true } },
      product: { select: { id: true, name: true } }
    },
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId);
      return {
        productionOrderId: body.productionOrderId,
        productId: product.id,
        productName: product.name,
        quantity: toNum(body.quantity),
        unitOfMeasure: body.unitOfMeasure || 'pcs',
        locationId: emptyToNull(body.locationId) || emptyToNull(body.warehouseId) || ctx.locationId,
        receivedDate: toDate(body.receivedDate, new Date()),
        costAllocation: toNum(body.costAllocation),
        batchNumber: emptyToNull(body.batchNumber),
        notes: emptyToNull(body.notes)
      };
    }
  },
  rework: {
    model: 'manufacturingRework',
    search: ['reworkNumber', 'productName', 'reason'],
    include: {
      productionOrder: { select: { id: true, orderNumber: true } },
      workCenter: { select: { id: true, name: true } }
    },
    numberField: 'reworkNumber',
    prefix: 'RW',
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId);
      return {
        reworkNumber: emptyToNull(body.reworkNumber) || (await nextNumber(prisma.manufacturingRework, 'reworkNumber', 'RW', ctx.companyId)),
        productionOrderId: body.productionOrderId,
        workOrderId: emptyToNull(body.workOrderId),
        productId: product.id,
        productName: product.name,
        quantity: toNum(body.quantity || body.reworkQty),
        unitOfMeasure: body.unitOfMeasure || 'pcs',
        reason: emptyToNull(body.reason),
        workCenterId: emptyToNull(body.workCenterId),
        operatorId: emptyToNull(body.operatorId),
        reworkDate: toDate(body.reworkDate, new Date()),
        estimatedCost: toNum(body.estimatedCost || body.cost),
        actualCost: toNum(body.actualCost || body.cost),
        status: body.status || 'Pending',
        notes: emptyToNull(body.notes)
      };
    }
  },
  inspections: {
    model: 'manufacturingQualityInspection',
    search: ['inspectionNumber', 'productName'],
    include: {
      productionOrder: { select: { id: true, orderNumber: true } },
      inspector: { select: { id: true, employeeCode: true, designation: true, department: true, userId: true } },
      inspectorUser: { select: { id: true, firstName: true, lastName: true, email: true } },
      qualityParameters: true
    },
    numberField: 'inspectionNumber',
    prefix: 'QI',
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId);
      const inspectorUserId =
        emptyToNull(body.inspectorUserId) ||
        emptyToNull(body.userId) ||
        emptyToNull(ctx.userId);
      if (!inspectorUserId) {
        const err = new Error('An application user is required as inspector. Sign in and try again.');
        err.status = 400;
        throw err;
      }
      // Ensure inspector user belongs to this company (tenant safety)
      const inspectorUser = await prisma.user.findFirst({
        where: {
          id: inspectorUserId,
          OR: [
            { companyId: ctx.companyId },
            { memberships: { some: { companyId: ctx.companyId, isActive: true } } }
          ]
        },
        select: { id: true }
      });
      if (!inspectorUser) {
        const err = new Error('Inspector user is not a member of this company');
        err.status = 400;
        throw err;
      }

      let inspectorId =
        emptyToNull(body.inspectorId) || emptyToNull(body.inspectorEmployeeId) || null;
      if (inspectorId) {
        const emp = await prisma.hrEmployee.findFirst({
          where: { id: inspectorId, companyId: ctx.companyId },
          select: { id: true }
        });
        if (!emp) {
          const err = new Error('Inspector employee was not found in this company');
          err.status = 400;
          throw err;
        }
      } else {
        // Optional: link HR employee when the inspector user has one
        const linked = await prisma.hrEmployee.findFirst({
          where: { companyId: ctx.companyId, userId: inspectorUserId },
          select: { id: true }
        });
        inspectorId = linked?.id || null;
      }

      const mappedParams = workflow.mapQualityParameters(
        body.qualityParameters || (Array.isArray(body.parameters) ? body.parameters : [])
      );
      return {
        inspectionNumber: emptyToNull(body.inspectionNumber) || (await nextNumber(prisma.manufacturingQualityInspection, 'inspectionNumber', 'QI', ctx.companyId)),
        productionOrderId: body.productionOrderId,
        workOrderId: emptyToNull(body.workOrderId),
        productId: product.id,
        productName: product.name,
        operationName: emptyToNull(body.operationName),
        inspectorId,
        inspectorUserId,
        inspectionDate: toDate(body.inspectionDate, new Date()),
        inspectionType: body.inspectionType === 'In-Process' ? 'InProcess' : (body.inspectionType || 'Final'),
        result: body.result || 'Pending',
        parameters: Array.isArray(body.parameters) ? null : (body.parameters || null),
        notes: emptyToNull(body.notes),
        ...(mappedParams.length ? { qualityParameters: { create: mappedParams } } : {})
      };
    }
  },
  'maintenance-requests': {
    model: 'manufacturingMaintenanceRequest',
    search: ['requestNumber', 'description'],
    include: { machine: { select: { id: true, name: true, machineCode: true } } },
    numberField: 'requestNumber',
    prefix: 'MR',
    async toCreate(body, ctx) {
      const machineId = emptyToNull(body.machineId);
      if (!machineId) {
        const err = new Error('Machine is required');
        err.status = 400;
        throw err;
      }
      return {
        requestNumber: emptyToNull(body.requestNumber) || (await nextNumber(prisma.manufacturingMaintenanceRequest, 'requestNumber', 'MR', ctx.companyId)),
        machineId,
        requestType: body.requestType || body.type || 'Corrective',
        priority: body.priority === 'Medium' ? 'Normal' : (body.priority || 'Normal'),
        description: emptyToNull(body.description),
        requestedDate: toDate(body.requestedDate, new Date()),
        requestedBy: ctx.userId,
        status: body.status === 'Open' ? 'Pending' : (body.status || 'Pending'),
        notes: emptyToNull(body.notes)
      };
    }
  },
  'maintenance-orders': {
    model: 'manufacturingMaintenanceOrder',
    search: ['orderNumber', 'description'],
    include: { machine: { select: { id: true, name: true, machineCode: true } } },
    numberField: 'orderNumber',
    prefix: 'MNT',
    async toCreate(body, ctx) {
      const machineId = emptyToNull(body.machineId);
      if (!machineId) {
        const err = new Error('Machine is required');
        err.status = 400;
        throw err;
      }
      return {
        orderNumber: emptyToNull(body.orderNumber) || (await nextNumber(prisma.manufacturingMaintenanceOrder, 'orderNumber', 'MNT', ctx.companyId)),
        requestId: emptyToNull(body.requestId),
        machineId,
        technicianId: emptyToNull(body.technicianId) || emptyToNull(body.technician),
        description: emptyToNull(body.description),
        scheduledStart: toDate(body.scheduledStart || body.startTime),
        scheduledEnd: toDate(body.scheduledEnd || body.endTime),
        actualStart: toDate(body.actualStart),
        actualEnd: toDate(body.actualEnd),
        downtime: toNum(body.downtime),
        status: body.status === 'Open' ? 'Scheduled' : (body.status || 'Scheduled'),
        cost: toNum(body.cost),
        notes: emptyToNull(body.notes)
      };
    }
  },
  'subcontract-vendors': {
    model: 'manufacturingSubcontractVendor',
    search: ['vendorCode', 'name', 'email', 'phone'],
    numberField: 'vendorCode',
    prefix: 'SCV',
    async toCreate(body, ctx) {
      return {
        vendorCode: emptyToNull(body.vendorCode) || (await nextNumber(prisma.manufacturingSubcontractVendor, 'vendorCode', 'SCV', ctx.companyId)),
        name: body.name || body.vendorName,
        contactPerson: emptyToNull(body.contactPerson),
        email: emptyToNull(body.email),
        phone: emptyToNull(body.phone),
        address: emptyToNull(body.address),
        services: Array.isArray(body.services) ? body.services : [],
        capacity: toNum(body.capacity),
        leadTimeDays: toNum(body.leadTimeDays),
        qualityRating: toNum(body.qualityRating),
        costRating: toNum(body.costRating),
        deliveryRating: toNum(body.deliveryRating),
        status: body.status || 'Active',
        notes: emptyToNull(body.notes)
      };
    }
  },
  'subcontract-orders': {
    model: 'manufacturingSubcontractOrder',
    search: ['orderNumber', 'productName'],
    include: {
      vendor: { select: { id: true, name: true, vendorCode: true } },
      productionOrder: { select: { id: true, orderNumber: true } },
      materialsSent: true,
      materialsReceived: true
    },
    numberField: 'orderNumber',
    prefix: 'SCO',
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId);
      const qty = toNum(body.quantity, 1);
      const unitCost = toNum(body.unitCost);
      const orderDate = toDate(body.orderDate, new Date());
      return {
        orderNumber: emptyToNull(body.orderNumber) || (await nextNumber(prisma.manufacturingSubcontractOrder, 'orderNumber', 'SCO', ctx.companyId)),
        vendorId: body.vendorId,
        productionOrderId: emptyToNull(body.productionOrderId),
        productId: product.id,
        productName: product.name,
        quantity: qty,
        unitOfMeasure: body.unitOfMeasure || 'pcs',
        unitCost,
        totalCost: toNum(body.totalCost, qty * unitCost),
        orderDate,
        expectedDeliveryDate: toDate(body.expectedDeliveryDate || body.dueDate, addDays(orderDate, 7)),
        actualDeliveryDate: toDate(body.actualDeliveryDate),
        status: body.status || 'Pending',
        notes: emptyToNull(body.notes) || emptyToNull(body.operationName)
      };
    }
  },
  'demand-planning': {
    model: 'manufacturingDemand',
    search: ['demandNumber', 'productName'],
    include: { product: { select: { id: true, name: true, sku: true } } },
    numberField: 'demandNumber',
    prefix: 'DEM',
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId);
      const demandType = String(body.demandType || 'Manual').replace(/\s+/g, '');
      return {
        demandNumber: emptyToNull(body.demandNumber) || (await nextNumber(prisma.manufacturingDemand, 'demandNumber', 'DEM', ctx.companyId)),
        productId: product.id,
        productName: product.name,
        demandType: ['SalesOrder', 'Forecast', 'Manual'].includes(demandType) ? demandType : 'Manual',
        sourceType: body.sourceType || (['SalesOrder', 'Forecast', 'Manual'].includes(demandType) ? demandType : 'Manual'),
        sourceId: emptyToNull(body.sourceId),
        quantity: toNum(body.quantity),
        requiredDate: toDate(body.requiredDate || body.period, new Date()),
        priority: body.priority === 'Medium' ? 'Normal' : (body.priority || 'Normal'),
        status: body.status || 'Open',
        notes: emptyToNull(body.notes)
      };
    }
  },
  mps: {
    model: 'manufacturingMPS',
    search: ['mpsNumber', 'productName', 'week', 'month'],
    include: { product: { select: { id: true, name: true, sku: true } } },
    numberField: 'mpsNumber',
    prefix: 'MPS',
    hasLocation: true,
    async toCreate(body, ctx) {
      const product = await requireProduct(ctx.companyId, body.productId);
      const now = isoWeek();
      return {
        mpsNumber: emptyToNull(body.mpsNumber) || (await nextNumber(prisma.manufacturingMPS, 'mpsNumber', 'MPS', ctx.companyId)),
        productId: product.id,
        productName: product.name,
        week: body.week || now.week,
        month: emptyToNull(body.month) || (body.period === 'month' ? String(new Date().getMonth() + 1) : null),
        year: toNum(body.year, now.year),
        plannedQuantity: toNum(body.plannedQuantity || body.quantity),
        actualQuantity: toNum(body.actualQuantity),
        locationId: emptyToNull(body.locationId) || ctx.locationId,
        status: body.status || 'Planned',
        notes: emptyToNull(body.notes)
      };
    }
  }
};

function serializeRow(resourceKey, row) {
  if (!row) return row;
  const extra = {};
  if (row.productionOrder) {
    extra.productionOrderNumber = row.productionOrder.orderNumber;
  }
  if (row.workCenter) extra.workCenterName = row.workCenter.name;
  if (row.machine) extra.machineName = row.machine.name;
  if (row.vendor) extra.vendorName = row.vendor.name;
  if (row.component) extra.productName = extra.productName || row.component.name;
  if (row.currentStatus && !row.status) extra.status = row.currentStatus;
  if (row.workCenterCode && !row.code) extra.code = row.workCenterCode;
  if (row.machineCode && !row.code) extra.code = row.machineCode;
  if (row.name && resourceKey === 'machines') extra.machineName = row.name;
  if (row.requestType) extra.type = row.requestType;
  if (row.issuedQuantity != null && row.quantity == null) extra.quantity = row.issuedQuantity;
  if (row.requiredQuantity != null) extra.requiredQty = row.requiredQuantity;
  if (row.reservedQuantity != null) extra.reservedQty = row.reservedQuantity;
  if (row.completedQuantity != null) extra.completedQty = row.completedQuantity;
  if (row.plannedQuantity != null) extra.plannedQty = row.plannedQuantity;
  if (row.quantity != null && resourceKey === 'rework') extra.reworkQty = row.quantity;
  if (row.inspector) {
    extra.inspector = row.inspector.employeeCode || row.inspector.id;
    extra.inspectorEmployeeId = row.inspector.id;
    extra.inspectorEmployeeCode = row.inspector.employeeCode;
    extra.inspectorDesignation = row.inspector.designation;
  }
  if (row.inspectorUser) {
    const uname = [row.inspectorUser.firstName, row.inspectorUser.lastName].filter(Boolean).join(' ').trim();
    extra.inspectorUserId = row.inspectorUser.id;
    extra.inspectorUserName = uname || row.inspectorUser.email;
    extra.inspectorName = row.inspector
      ? `${row.inspector.employeeCode || ''} ${uname}`.trim() + (row.inspector.designation ? ` — ${row.inspector.designation}` : '')
      : (uname || row.inspectorUser.email);
  } else if (row.inspectorUserId) {
    extra.inspectorUserId = row.inspectorUserId;
  }
  if (row.overheadCost != null) extra.overhead = row.overheadCost;
  if (row.hourlyOperatingCost != null) extra.hourlyCost = row.hourlyOperatingCost;
  if (row.components) {
    extra.components = row.components.map((c) => ({
      ...c,
      productId: c.componentId,
      productName: c.componentName,
      sku: c.component?.sku,
      scrapPct: c.scrapPercentage,
      expectedDamageMode: c.expectedDamageMode || (Number(c.scrapPercentage) > 0 ? 'percent' : Number(c.expectedDamageQty) > 0 ? 'qty' : 'none'),
      expectedDamageQty: c.expectedDamageQty || 0,
      ...(() => {
        const per = workflow.componentPerUnit(c, row.quantity || 1);
        return {
          normalQtyPerUnit: per.normalPerUnit,
          expectedDamagePerUnit: per.damagePerUnit,
          totalIssuePerUnit: per.totalPerUnit
        };
      })(),
      substituteName: c.substituteMaterial,
      operationName: c.operationSequence != null ? `Op ${c.operationSequence}` : null,
      unit: c.unitOfMeasure
    }));
  }
  if (row.operations) extra.operations = row.operations;
  if (row.qualityParameters) extra.qualityParameters = row.qualityParameters;
  if (row.demandType) extra.demandType = row.demandType;
  if (row.salesOrderReference) extra.salesOrderId = row.salesOrderReference;
  if (row.week || row.month) extra.period = row.month || row.week;
  return { ...row, ...extra };
}

function delegateOf(key) {
  const spec = RESOURCES[key];
  if (!spec) return null;
  return prisma[spec.model];
}

function locationScope(req, spec) {
  const locationId = emptyToNull(req.query.locationId) || emptyToNull(req.body?.locationId);
  return locationId;
}

const listResource = wrap(async (req, res) => {
  const key = req.mfgResource || req.params.resource;
  const spec = RESOURCES[key];
  const delegate = delegateOf(key);
  if (!spec || !delegate) return fail(res, 404, 'Unknown manufacturing resource');
  const { companyId } = req.mfg;
  const { page, limit, skip } = paginationParams(req);
  const where = { companyId };
  const clauses = [];
  const searchClause = searchOr(spec.search || [], req.query.search);
  if (searchClause.OR) clauses.push(searchClause);
  if (req.query.status && req.query.status !== 'All') {
    if (key === 'machines') where.currentStatus = req.query.status;
    else if (key === 'production-orders' && String(req.query.status) === 'Pending') {
      where.status = { in: ['Draft', 'Planned', 'Released'] };
    } else if (key === 'production-orders' && String(req.query.status) === 'Completed') {
      where.status = { in: ['Completed', 'Closed'] };
    } else if (key === 'production-orders' && String(req.query.status) === 'In Progress') {
      where.status = { in: ['In Progress', 'Paused', 'Partially Completed'] };
    } else where.status = req.query.status;
  }
  const locationId = locationScope(req, spec);
  if (locationId && spec.hasLocation) {
    if (key === 'production-orders') {
      clauses.push({
        OR: [
          { locationId },
          { locationId: null },
          { sourceWarehouseId: locationId },
        ],
      });
    } else if (spec.locationSoft) {
      clauses.push({ OR: [{ locationId }, { locationId: null }] });
    } else {
      where.locationId = locationId;
    }
  }
  if (req.query.productId && (spec.search || []).includes('productName')) {
    where.productId = req.query.productId;
  }
  if (req.query.productionOrderId) {
    where.productionOrderId = req.query.productionOrderId;
  }
  if (clauses.length) where.AND = clauses;
  const [data, total] = await Promise.all([
    delegate.findMany({
      where,
      include: spec.include,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    }),
    delegate.count({ where })
  ]);
  return ok(res, data.map((row) => serializeRow(key, row)), {
    pagination: paginationMeta(page, limit, total)
  });
});

const getResource = wrap(async (req, res) => {
  const key = req.mfgResource || req.params.resource;
  const spec = RESOURCES[key];
  const delegate = delegateOf(key);
  if (!spec || !delegate) return fail(res, 404, 'Unknown manufacturing resource');
  const row = await delegate.findFirst({
    where: { id: req.params.id, companyId: req.mfg.companyId },
    include: spec.include
  });
  if (!row) return fail(res, 404, 'Record not found');
  return ok(res, serializeRow(key, row));
});

const createResource = wrap(async (req, res) => {
  const key = req.mfgResource || req.params.resource;
  const spec = RESOURCES[key];
  const delegate = delegateOf(key);
  if (!spec || !delegate || !spec.toCreate) return fail(res, 404, 'Unknown manufacturing resource');
  const locationId = emptyToNull(req.body?.locationId) || emptyToNull(req.query.locationId);
  const payload = await spec.toCreate(req.body || {}, {
    companyId: req.mfg.companyId,
    userId: req.mfg.userId,
    locationId
  });
  if (!payload.name && spec.model === 'manufacturingWorkCenter') {
    return fail(res, 400, 'Name is required');
  }
  const NO_UPDATED_BY = new Set([
    'manufacturingMaterialConsumption',
    'manufacturingScrap',
    'manufacturingByProduct',
    'manufacturingQualityInspection',
    'manufacturingMRP'
  ]);
  const data = {
    ...payload,
    companyId: req.mfg.companyId,
    createdBy: req.mfg.userId
  };
  if (!NO_UPDATED_BY.has(spec.model)) data.updatedBy = req.mfg.userId;
  const created = await prisma.$transaction(async (tx) => {
    const row = await tx[spec.model].create({
      data,
      include: spec.include
    });
    const settings = await workflow.companySettings(tx, req.mfg.companyId);
    const allowNegative = Boolean(settings.allowNegativeInventory);
    if (key === 'material-issues' && row.fromLocationId && row.componentId) {
      const issueProduct = await tx.product.findFirst({
        where: { id: row.componentId, companyId: req.mfg.companyId },
        select: { costPrice: true }
      });
      await workflow.postStockOut(tx, {
        companyId: req.mfg.companyId,
        productId: row.componentId,
        locationId: row.fromLocationId,
        qty: row.issuedQuantity,
        productName: row.componentName,
        allowNegative,
        createdBy: req.mfg.userId,
        reference: row.productionOrderId || row.id,
        reason: 'Production Issue (Material Issue)',
        notes: row.componentName ? `Material issue: ${row.componentName}` : null,
        unitCost: issueProduct?.costPrice != null ? Number(issueProduct.costPrice) : undefined,
        accountingReasonKey: 'production_issue'
      });
      if (row.reservationId) {
        const reservation = await tx.manufacturingMaterialReservation.findUnique({
          where: { id: row.reservationId }
        });
        if (reservation) {
          const issued = Number(row.issuedQuantity || 0);
          const reserved = Math.max(0, Number(reservation.reservedQuantity || 0) - issued);
          await tx.manufacturingMaterialReservation.update({
            where: { id: reservation.id },
            data: {
              reservedQuantity: reserved,
              status: reserved <= 0 ? 'Completed' : 'PartiallyReserved'
            }
          });
        }
      }
      await tx.manufacturingMaterialIssue.update({
        where: { id: row.id },
        data: { inventoryPosted: true }
      });
    }
    if (key === 'by-products' && row.locationId && row.productId) {
      await workflow.postStockIn(tx, {
        companyId: req.mfg.companyId,
        productId: row.productId,
        locationId: row.locationId,
        qty: row.quantity,
        productName: row.productName,
        createdBy: req.mfg.userId,
        reference: row.productionOrderId || row.id,
        reason: 'Production Receipt (By-Product)'
      });
      await tx.manufacturingByProduct.update({
        where: { id: row.id },
        data: { inventoryPosted: true }
      });
    }
    return tx[spec.model].findFirst({
      where: { id: row.id },
      include: spec.include
    });
  });
  return ok(res, serializeRow(key, created));
});

const updateResource = wrap(async (req, res) => {
  const key = req.mfgResource || req.params.resource;
  const spec = RESOURCES[key];
  const delegate = delegateOf(key);
  if (!spec || !delegate) return fail(res, 404, 'Unknown manufacturing resource');
  const existing = await delegate.findFirst({
    where: { id: req.params.id, companyId: req.mfg.companyId }
  });
  if (!existing) return fail(res, 404, 'Record not found');
  if (key === 'production-orders' && ['Closed', 'Cancelled', 'Closed Short'].includes(existing.status)) {
    return fail(res, 400, `A ${existing.status} manufacturing order cannot be edited`);
  }
  const body = req.body || {};
  const NO_UPDATED_BY = new Set([
    'manufacturingMaterialConsumption',
    'manufacturingScrap',
    'manufacturingByProduct',
    'manufacturingQualityInspection',
    'manufacturingMRP'
  ]);
  const data = NO_UPDATED_BY.has(spec.model) ? {} : { updatedBy: req.mfg.userId };
  const assign = (from, to = from) => {
    if (body[from] !== undefined) data[to] = body[from];
  };
  ['status', 'notes', 'description', 'priority', 'version'].forEach((f) => assign(f));
  if (body.name !== undefined) data.name = body.name;
  if (body.machineName !== undefined) data.name = body.machineName;
  if (body.currentStatus !== undefined || body.status !== undefined) {
    if (key === 'machines') data.currentStatus = body.currentStatus || body.status;
  }
  if (body.plannedQuantity !== undefined) data.plannedQuantity = toNum(body.plannedQuantity);
  if (body.quantity !== undefined && existing.quantity !== undefined) data.quantity = toNum(body.quantity);
  if (key === 'boms' && Array.isArray(body.components)) {
    const components = await mapBomComponents(
      req.mfg.companyId,
      body.components,
      toNum(body.quantity, existing.quantity || 1)
    );
    data.components = { deleteMany: {}, create: components };
    data.totalEstimatedCost = components.reduce((s, c) => s + Number(c.estimatedCost || 0), 0);
  }
  if (key === 'routings' && Array.isArray(body.operations)) {
    const operations = await mapRoutingOperations(req.mfg.companyId, body.operations);
    data.operations = { deleteMany: {}, create: operations };
    data.totalEstimatedTime = operations.reduce(
      (s, o) => s + Number(o.setupTime || 0) + Number(o.runTime || 0) + Number(o.queueTime || 0),
      0
    );
    data.totalEstimatedCost = operations.reduce((s, o) => s + Number(o.estimatedCost || 0), 0);
  }
  ['department', 'factory', 'shift', 'version', 'batchNumber', 'demandType', 'salesOrderReference'].forEach((f) => {
    if (body[f] !== undefined) data[f] = body[f];
  });
  if (body.capacity !== undefined) data.capacity = toNum(body.capacity);
  if (body.efficiency !== undefined) data.efficiency = toNum(body.efficiency);
  if (body.costPerHour !== undefined) data.costPerHour = toNum(body.costPerHour);
  if (body.hourlyOperatingCost !== undefined || body.hourlyCost !== undefined) {
    data.hourlyOperatingCost = toNum(body.hourlyOperatingCost || body.hourlyCost);
  }
  if (body.effectiveFrom !== undefined) data.effectiveFrom = toDate(body.effectiveFrom);
  if (body.effectiveTo !== undefined) data.effectiveTo = toDate(body.effectiveTo);
  if (key === 'inspections' && Array.isArray(body.qualityParameters)) {
    data.qualityParameters = {
      deleteMany: {},
      create: workflow.mapQualityParameters(body.qualityParameters)
    };
    if (body.result !== undefined) data.result = body.result;
  }
  if (body.productId && (spec.search || []).includes('productName')) {
    const product = await requireProduct(req.mfg.companyId, body.productId);
    data.productId = product.id;
    data.productName = product.name;
  }
  if (key === 'production-orders') {
    ['sourceWarehouseId', 'wipWarehouseId', 'finishedGoodsWarehouseId'].forEach((f) => {
      if (body[f] !== undefined) data[f] = emptyToNull(body[f]);
    });
  }
  const updated = await delegate.update({
    where: { id: existing.id },
    data,
    include: spec.include
  });
  return ok(res, serializeRow(key, updated));
});

const removeResource = wrap(async (req, res) => {
  const key = req.mfgResource || req.params.resource;
  const spec = RESOURCES[key];
  const delegate = delegateOf(key);
  if (!spec || !delegate) return fail(res, 404, 'Unknown manufacturing resource');
  const existing = await delegate.findFirst({
    where: { id: req.params.id, companyId: req.mfg.companyId },
    select: { id: true }
  });
  if (!existing) return fail(res, 404, 'Record not found');
  await delegate.delete({ where: { id: existing.id } });
  return ok(res, { id: existing.id });
});

async function loadOrder(companyId, id) {
  const order = await prisma.manufacturingProductionOrder.findFirst({
    where: { id, companyId },
    include: {
      bom: { include: { components: { include: { component: { select: { id: true, costPrice: true, name: true, sku: true } } } } } },
      routing: { include: { operations: { include: { workCenter: true, machine: true } } } },
      workOrders: { include: { workCenter: true, machine: true } },
      materialReservations: {
        include: {
          materialIssues: true,
          component: { select: { id: true, name: true, sku: true, stockUnitName: true, costPrice: true } }
        }
      },
      materialIssues: { include: { component: { select: { id: true, costPrice: true, name: true } } } },
      scraps: true,
      reworks: true,
      byProducts: true,
      qualityInspections: { include: { qualityParameters: true } },
      product: { select: { id: true, name: true, sku: true, stockUnitName: true, costPrice: true } },
      sourceWarehouse: { select: { id: true, name: true } },
      wipWarehouse: { select: { id: true, name: true } },
      finishedGoodsWarehouse: { select: { id: true, name: true } },
      creator: { select: { id: true, firstName: true, lastName: true, email: true } }
    }
  });
  if (!order) {
    const err = new Error('Production order not found');
    err.status = 404;
    throw err;
  }
  return order;
}

const getProductionOrder = wrap(async (req, res) => {
  let order = await loadOrder(req.mfg.companyId, req.params.id);
  let rolled = workflow.rollupOrderFromWorkOrders(order, order.workOrders || []);
  const ready = workflow.shopFloorCompletionReady(
    { ...order, ...rolled },
    order.workOrders || [],
    order.materialReservations || []
  );
  if (ready && workflow.canonicalStatus(order.status) !== 'Completed') {
    try {
      const status = workflow.assertTransition(order.status, 'Completed');
      await prisma.$transaction(async (tx) => {
        await tx.manufacturingProductionOrder.update({
          where: { id: order.id },
          data: {
            status,
            producedQuantity: rolled.producedQuantity,
            scrapQuantity: rolled.scrapQuantity,
            rejectedQuantity: rolled.rejectedQuantity,
            remainingQuantity: rolled.remainingQuantity,
            progress: 100,
            actualEndDate: order.actualEndDate || new Date(),
            updatedBy: req.mfg.userId
          }
        });
        await workflow.recordHistory(tx, {
          entityType: 'production-order',
          entityId: order.id,
          fromStatus: order.status,
          toStatus: status,
          reason: 'All operations complete and planned quantity produced',
          createdBy: req.mfg.userId,
          companyId: req.mfg.companyId
        });
      });
      order = await loadOrder(req.mfg.companyId, req.params.id);
      rolled = workflow.rollupOrderFromWorkOrders(order, order.workOrders || []);
    } catch (_err) {
      // Illegal transitions stay on the persisted status; quantities still overlay.
    }
  }
  return ok(res, serializeRow('production-orders', {
    ...order,
    ...rolled,
    goodQuantity: rolled.producedQuantity,
    scrappedQuantity: rolled.scrapQuantity
  }));
});

const releaseOrder = wrap(async (req, res) => {
  const { companyId, userId } = req.mfg;
  const order = await loadOrder(companyId, req.params.id);
  if (!['Draft', 'Planned'].includes(order.status)) {
    return fail(res, 400, `Cannot release an order in ${order.status} status`);
  }
  const locationId = emptyToNull(order.sourceWarehouseId);
  if (!locationId) {
    return fail(res, 400, workflow.SOURCE_WAREHOUSE_REQUIRED);
  }
  const stocks = await stockMap(companyId, locationId, { requireWarehouse: true });
  await prisma.$transaction(async (tx) => {
    if (order.bom?.components?.length && order.materialReservations.length === 0) {
      for (const comp of order.bom.components) {
        const breakdown = workflow.componentRequirement(comp, order.plannedQuantity, order.bom?.quantity || 1);
        const required = breakdown.totalQuantity;
        const stock = stocks.get(comp.componentId) || { available: 0 };
        const reserved = Math.min(stock.available, required);
        if (reserved > 0) {
          await workflow.reserveComponent(tx, {
            companyId,
            productId: comp.componentId,
            locationId,
            qty: reserved
          });
        }
        await tx.manufacturingMaterialReservation.create({
          data: {
            reservationNumber: await nextNumber(tx.manufacturingMaterialReservation, 'reservationNumber', 'RES', companyId),
            productionOrderId: order.id,
            componentId: comp.componentId,
            componentName: comp.componentName,
            requiredQuantity: required,
            normalQuantity: breakdown.normalQuantity,
            expectedDamageQuantity: breakdown.expectedDamageQuantity,
            actualConsumedQuantity: 0,
            actualDamagedQuantity: 0,
            usageRecorded: false,
            availableQuantity: stock.available,
            reservedQuantity: reserved,
            shortageQuantity: Math.max(0, required - reserved),
            locationId,
            status: reserved >= required ? 'Reserved' : reserved > 0 ? 'PartiallyReserved' : 'Pending',
            createdBy: userId,
            companyId
          }
        });
      }
    }
    // Job Cards: routing ops → BOM ops → fallback "Manufacture".
    if (order.workOrders.length === 0) {
      const fgProduct = await tx.product.findFirst({
        where: { id: order.productId },
        select: { id: true, name: true, stockUnitName: true }
      });
      const bomItems = (order.bom?.components || []).map((c) => ({
        itemCode: c.componentId,
        itemName: c.componentName,
        uom: c.unitOfMeasure || 'Nos',
        sourceWarehouse: order.sourceWarehouseId || null,
        ...(() => {
          const req = workflow.componentRequirement(c, order.plannedQuantity, order.bom?.quantity || 1);
          return {
            requiredQty: req.totalQuantity,
            normalQty: req.normalQuantity,
            expectedDamageQty: req.expectedDamageQuantity
          };
        })(),
        transferredQty: 0,
        consumedQty: 0,
        damagedQty: 0
      }));

      const resolveWorkCenterId = async (raw) => {
        if (!raw) return null;
        const key = String(raw).trim();
        if (!key) return null;
        const found = await tx.manufacturingWorkCenter.findFirst({
          where: {
            companyId,
            OR: [
              { id: key },
              { name: { equals: key, mode: 'insensitive' } },
              { workCenterCode: { equals: key, mode: 'insensitive' } }
            ]
          },
          select: { id: true }
        });
        return found?.id || null;
      };

      let ops = [];
      if (order.routing?.operations?.length) {
        ops = order.routing.operations.map((op) => ({
          operationName: op.operationName,
          sequence: op.sequence || 1,
          workCenterId: op.workCenterId || null,
          machineId: op.machineId || null
        }));
      } else {
        const bomOps = Array.isArray(order.bom?.operations) ? order.bom.operations : [];
        for (let i = 0; i < bomOps.length; i += 1) {
          const op = bomOps[i] || {};
          const name = String(op.operation || op.operationName || '').trim();
          if (!name) continue;
          ops.push({
            operationName: name,
            sequence: Number(op.sequenceId || op.sequence || i + 1),
            workCenterId: await resolveWorkCenterId(
              op.workstation || op.workCenterId || op.workstationId
            ),
            machineId: null
          });
        }
      }
      if (!ops.length) {
        ops = [{ operationName: 'Manufacture', sequence: 1, workCenterId: null, machineId: null }];
      }

      for (const op of ops) {
        await tx.manufacturingWorkOrder.create({
          data: {
            workOrderNumber: await nextNumber(tx.manufacturingWorkOrder, 'workOrderNumber', 'JC', companyId),
            productionOrderId: order.id,
            operationName: op.operationName,
            sequence: op.sequence || 1,
            workCenterId: op.workCenterId || null,
            machineId: op.machineId || null,
            plannedQuantity: order.plannedQuantity,
            completedQuantity: 0,
            pendingQty: order.plannedQuantity,
            status: 'Pending',
            postingDate: new Date(),
            finishedGood: order.productId,
            productionItem: order.productId,
            itemName: order.productName || fgProduct?.name || null,
            bomNo: order.bomId || null,
            semiFgBom: order.bomId || null,
            stockUom: fgProduct?.stockUnitName || 'Nos',
            sourceWarehouse: order.sourceWarehouseId || null,
            wipWarehouse: order.wipWarehouseId || order.sourceWarehouseId || null,
            targetWarehouse: order.finishedGoodsWarehouseId || order.sourceWarehouseId || null,
            items: bomItems,
            qualityInspectionTemplate:
              order.bom?.qualityInspectionTemplate ||
              (order.bom?.inspectionRequired ? 'Required' : null),
            createdBy: userId,
            companyId
          }
        });
      }
    }
    await tx.manufacturingWIP.create({
      data: {
        productionOrderId: order.id,
        productId: order.productId,
        productName: order.productName,
        quantity: order.plannedQuantity,
        currentOperation:
          order.routing?.operations?.[0]?.operationName ||
          (Array.isArray(order.bom?.operations) && order.bom.operations[0]
            ? order.bom.operations[0].operation || order.bom.operations[0].operationName
            : null),
        workCenterId: order.routing?.operations?.[0]?.workCenterId || null,
        locationId: order.wipWarehouseId || order.locationId,
        startTime: new Date(),
        expectedCompletion: order.dueDate,
        status: 'InProgress',
        createdBy: userId,
        companyId
      }
    });
    // Actual Start belongs to shop-floor Start — not Release.
    await tx.manufacturingProductionOrder.update({
      where: { id: order.id },
      data: { status: 'Released', updatedBy: userId }
    });
    await workflow.recordHistory(tx, {
      entityType: 'production-order',
      entityId: order.id,
      fromStatus: order.status,
      toStatus: 'Released',
      createdBy: userId,
      companyId
    });
  });
  const updated = await loadOrder(companyId, order.id);
  return ok(res, serializeRow('production-orders', updated));
});

const setOrderStatus = (nextStatus, extra = {}) =>
  wrap(async (req, res) => {
    const order = await loadOrder(req.mfg.companyId, req.params.id);
    const next = workflow.assertTransition(order.status, nextStatus);
    if (workflow.canonicalStatus(order.status) === next && next !== 'Cancelled') {
      return ok(res, serializeRow('production-orders', order));
    }
    await prisma.$transaction(async (tx) => {
      if (next === 'Cancelled') {
        await workflow.reverseFinishedGoodsReceipt(tx, order, {
          companyId: req.mfg.companyId,
          userId: req.mfg.userId
        });
        await workflow.reverseIssuedMaterials(tx, order, {
          companyId: req.mfg.companyId,
          userId: req.mfg.userId,
          reason: 'Cancel Production Issue'
        });
        await workflow.releaseRemainingReservations(tx, order, req.mfg.companyId, {
          cancelled: true
        });
        await tx.manufacturingMaterialReservation.updateMany({
          where: { productionOrderId: order.id, companyId: req.mfg.companyId },
          data: {
            actualConsumedQuantity: 0,
            actualDamagedQuantity: 0,
            usageRecorded: false
          }
        });
        await tx.manufacturingScrap.deleteMany({
          where: {
            productionOrderId: order.id,
            companyId: req.mfg.companyId,
            inventoryPosted: false,
            reason: 'Actual raw material damage'
          }
        });
        await workflow.cancelChildJobCards(tx, order, req.mfg.userId);
        const costing = require('../services/mfgCostingService');
        const accounting = require('../services/mfgCostAccounting');
        await accounting.reverseOrderAbsorptions(tx, {
          companyId: req.mfg.companyId,
          userId: req.mfg.userId,
          productionOrderId: order.id
        });
        await costing.reverseCapitalization(tx, order.id);
      }
      await tx.manufacturingProductionOrder.update({
        where: { id: order.id },
        data: {
          status: next,
          updatedBy: req.mfg.userId,
          notes: req.body?.reason ? `${order.notes || ''}\n${req.body.reason}`.trim() : order.notes,
          ...(next === 'Cancelled'
            ? {
                inventoryPosted: false,
                producedQuantity: 0,
                remainingQuantity: Number(order.plannedQuantity || 0)
              }
            : {}),
          ...extra(order, req)
        }
      });
      await workflow.recordHistory(tx, {
        entityType: 'production-order',
        entityId: order.id,
        fromStatus: order.status,
        toStatus: next,
        reason: req.body?.reason,
        createdBy: req.mfg.userId,
        companyId: req.mfg.companyId
      });
    });
    return ok(res, serializeRow('production-orders', await loadOrder(req.mfg.companyId, order.id)));
  });

const pauseOrder = setOrderStatus('Paused', () => ({}));
const resumeOrder = setOrderStatus('In Progress', () => ({}));
const closeOrder = setOrderStatus('Closed', () => ({}));
const cancelOrder = setOrderStatus('Cancelled', () => ({}));

const startOrder = wrap(async (req, res) => {
  const order = await loadOrder(req.mfg.companyId, req.params.id);
  const next = workflow.assertTransition(order.status, 'In Progress');
  if (workflow.canonicalStatus(order.status) === next) {
    return ok(res, serializeRow('production-orders', order));
  }
  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.manufacturingProductionOrder.update({
      where: { id: order.id },
      data: {
        status: next,
        actualStartDate: order.actualStartDate || new Date(),
        updatedBy: req.mfg.userId
      }
    });
    await workflow.recordHistory(tx, {
      entityType: 'production-order',
      entityId: order.id,
      fromStatus: order.status,
      toStatus: next,
      createdBy: req.mfg.userId,
      companyId: req.mfg.companyId
    });
    return row;
  });
  return ok(res, serializeRow('production-orders', updated));
});

const completeOrder = wrap(async (req, res) => {
  const order = await loadOrder(req.mfg.companyId, req.params.id);
  const planned = Number(order.plannedQuantity || 0);
  const already = Number(order.producedQuantity || 0);
  const remainingToProduce = Math.max(0, planned - already);
  const maxReceipt = order.inventoryPosted
    ? remainingToProduce
    : Math.max(remainingToProduce, already);
  const canReceive =
    ['Released', 'In Progress', 'Paused', 'Partially Completed'].includes(order.status) ||
    (order.status === 'Completed' && maxReceipt > 0);
  if (!canReceive) {
    return fail(res, 400, `Cannot receive finished goods for an order in ${order.status} status`);
  }
  const thisReceipt = toNum(req.body?.goodQuantity ?? req.body?.producedQuantity, maxReceipt);
  if (thisReceipt <= 0) return fail(res, 400, 'Enter a quantity to receive');
  if (thisReceipt > maxReceipt) {
    return fail(res, 400, `Cannot receive ${thisReceipt}. Remaining quantity is ${maxReceipt}.`);
  }
  const scrap = toNum(req.body?.scrapQuantity, order.scrapQuantity);
  const rework = toNum(req.body?.reworkQuantity, order.reworkQuantity);
  const rejected = toNum(req.body?.rejectedQuantity, order.rejectedQuantity);
  const produced = order.inventoryPosted ? already + thisReceipt : Math.max(already, thisReceipt);
  const remaining = Math.max(0, planned - produced);
  const nextStatus = remaining <= 0 ? 'Completed' : 'Partially Completed';
  const warehouseId = emptyToNull(req.body?.warehouseId) || order.finishedGoodsWarehouseId || order.locationId;
  if (!warehouseId) return fail(res, 400, 'Finished goods warehouse is required');
  const reservations = order.materialReservations || [];
  if ((order.bom?.components || []).length && !reservations.length) {
    return fail(
      res,
      400,
      'Cannot receive finished goods until the Work Order is released and materials are reserved/issued.'
    );
  }
  if (!workflow.materialsIssueComplete(reservations)) {
    return fail(
      res,
      400,
      'Cannot receive finished goods until all required materials are issued. Use Issue Materials first.'
    );
  }
  if (order.bom?.inspectionRequired) {
    const passedQi = (order.qualityInspections || []).some(
      (qi) => String(qi.result || '') === 'Passed'
    );
    if (!passedQi) {
      return fail(
        res,
        400,
        'Quality Inspection must Pass before receiving finished goods for this BOM.'
      );
    }
  }
  const updated = await prisma.$transaction(async (tx) => {
    const costing = require('../services/mfgCostingService');
    await costing.absorbCurrentCosts(tx, req.mfg.companyId, req.mfg.userId, order.id);
    const { unitCost, costBasis } = await workflow.productionReceiptCost(
      tx, req.mfg.companyId, order, thisReceipt, Math.max(planned, produced)
    );
    await costing.capitalizeReceipt(tx, req.mfg.companyId, order.id, thisReceipt, nextStatus === 'Completed');
    await workflow.postStockIn(tx, {
      companyId: req.mfg.companyId,
      productId: order.productId,
      locationId: warehouseId,
      qty: thisReceipt,
      productName: order.productName,
      createdBy: req.mfg.userId,
      reference: order.orderNumber || order.id,
      reason: 'Production Receipt',
      fifo: {
        kind: 'finished',
        productionKey: order.orderNumber || order.id,
        wipFraction: nextStatus === 'Completed' ? 1 : Math.min(1, thisReceipt / Math.max(thisReceipt, planned - Number(order.producedQuantity || 0))),
      },
      notes: `Finished goods received against ${order.orderNumber || order.id}. Cost basis: ${costBasis}.`,
      unitCost,
      accountingReasonKey: 'production_receipt'
    });
    if (unitCost != null && Number.isFinite(unitCost) && unitCost > 0 &&
        !await tx.inventoryFifoCutover.findUnique({ where: { companyId: req.mfg.companyId } })) {
      await tx.product.update({
        where: { id: order.productId },
        data: { costPrice: unitCost }
      }).catch(() => null);
    }
    if (nextStatus === 'Completed') {
      await workflow.releaseRemainingReservations(tx, order, req.mfg.companyId);
      await tx.manufacturingWIP.updateMany({
        where: { productionOrderId: order.id, status: 'InProgress' },
        data: { status: 'Completed', updatedBy: req.mfg.userId }
      });
      // Keep Job Cards in sync with WO completion (status/qty must not stay 0/Completed).
      const jobCards = await tx.manufacturingWorkOrder.findMany({
        where: {
          productionOrderId: order.id,
          status: { notIn: ['Cancelled'] }
        }
      });
      for (const jc of jobCards) {
        const alreadyQty = Number(jc.completedQuantity || 0);
        const qty = alreadyQty > 0 ? alreadyQty : produced;
        const plannedJc = Number(jc.plannedQuantity || planned);
        const start = jc.startTime ? new Date(jc.startTime) : new Date();
        const end = jc.endTime ? new Date(jc.endTime) : new Date();
        const mins = Math.max(0, (end.getTime() - start.getTime()) / 60000);
        const prevLogs = Array.isArray(jc.timeLogs) ? jc.timeLogs : [];
        const needsLog = alreadyQty <= 0 && prevLogs.length === 0;
        await tx.manufacturingWorkOrder.update({
          where: { id: jc.id },
          data: {
            status: 'Completed',
            completedQuantity: qty,
            manufacturedQty: qty,
            pendingQty: Math.max(0, plannedJc - qty),
            endTime: jc.endTime || end,
            startTime: jc.startTime || start,
            timeLogs: needsLog
              ? [
                  ...prevLogs,
                  {
                    fromTime: start.toISOString(),
                    toTime: end.toISOString(),
                    timeInMins: Math.round(mins * 100) / 100,
                    completedQty: qty,
                    note: 'Auto-closed on Work Order Complete & Receive FG'
                  }
                ]
              : prevLogs,
            totalTimeInMins: needsLog
              ? Math.round((Number(jc.totalTimeInMins || 0) + mins) * 100) / 100
              : Math.round(Number(jc.totalTimeInMins || 0) * 100) / 100,
            updatedBy: req.mfg.userId
          }
        });
      }
    } else {
      await tx.manufacturingWorkOrder.updateMany({
        where: {
          productionOrderId: order.id,
          status: 'Completed',
          completedQuantity: { lt: planned }
        },
        data: { status: 'In Progress', endTime: null, updatedBy: req.mfg.userId }
      });
    }
    const row = await tx.manufacturingProductionOrder.update({
      where: { id: order.id },
      data: {
        status: nextStatus,
        producedQuantity: produced,
        scrapQuantity: scrap,
        reworkQuantity: rework,
        rejectedQuantity: rejected,
        remainingQuantity: remaining,
        progress: planned ? Math.min(100, (produced / planned) * 100) : 100,
        actualEndDate: nextStatus === 'Completed' ? new Date() : null,
        batchNumber: emptyToNull(req.body?.batchNumber) || order.batchNumber,
        finishedGoodsWarehouseId: warehouseId || order.finishedGoodsWarehouseId,
        inventoryPosted: true,
        updatedBy: req.mfg.userId
      }
    });
    await workflow.recordHistory(tx, {
      entityType: 'production-order',
      entityId: order.id,
      fromStatus: order.status,
      toStatus: nextStatus,
      reason: `${produced} of ${planned} units received`,
      createdBy: req.mfg.userId,
      companyId: req.mfg.companyId
    });
    return row;
  });
  return ok(res, serializeRow('production-orders', updated));
});

const closeShortOrder = wrap(async (req, res) => {
  const order = await loadOrder(req.mfg.companyId, req.params.id);
  const reason = emptyToNull(req.body?.reason);
  if (!reason) return fail(res, 400, 'A reason is required to close short');
  const planned = Number(order.plannedQuantity || 0);
  const produced = Number(order.producedQuantity || 0);
  const remaining = Math.max(0, planned - produced);
  if (remaining <= 0) return fail(res, 400, 'This order has no remaining quantity to close short');
  const allowed =
    ['Released', 'In Progress', 'Paused', 'Partially Completed'].includes(order.status) ||
    (order.status === 'Completed' && remaining > 0);
  if (!allowed) {
    return fail(res, 400, `Cannot close short an order in ${order.status} status`);
  }
  const updated = await prisma.$transaction(async (tx) => {
    await workflow.releaseRemainingReservations(tx, order, req.mfg.companyId);
    const row = await tx.manufacturingProductionOrder.update({
      where: { id: order.id },
      data: {
        status: 'Closed Short',
        remainingQuantity: remaining,
        actualEndDate: new Date(),
        notes: `${order.notes || ''}\nClosed short: ${reason}`.trim(),
        updatedBy: req.mfg.userId
      }
    });
    await workflow.recordHistory(tx, {
      entityType: 'production-order',
      entityId: order.id,
      fromStatus: order.status,
      toStatus: 'Closed Short',
      reason: `Closed short: ${remaining} of ${planned} not produced. ${reason}`,
      createdBy: req.mfg.userId,
      companyId: req.mfg.companyId
    });
    return row;
  });
  return ok(res, serializeRow('production-orders', updated));
});

const orderMaterials = wrap(async (req, res) => {
  const order = await loadOrder(req.mfg.companyId, req.params.id);
  let rows = order.materialReservations || [];
  const fallbackWarehouseId = emptyToNull(order.sourceWarehouseId) || emptyToNull(order.locationId);
  const toRepair = rows.filter((r) => !emptyToNull(r.locationId) && fallbackWarehouseId);
  if (toRepair.length) {
    await prisma.manufacturingMaterialReservation.updateMany({
      where: {
        id: { in: toRepair.map((r) => r.id) },
        companyId: req.mfg.companyId,
        locationId: null
      },
      data: { locationId: fallbackWarehouseId }
    });
    rows = rows.map((r) => (emptyToNull(r.locationId) ? r : { ...r, locationId: fallbackWarehouseId }));
  }
  const warehouseIds = [
    ...new Set(rows.map((r) => workflow.resolveMaterialWarehouseId(order, r)).filter(Boolean))
  ];
  const stockRows = rows.length && warehouseIds.length
    ? await prisma.productStock.findMany({
        where: {
          companyId: req.mfg.companyId,
          productId: { in: rows.map((r) => r.componentId) },
          locationId: { in: warehouseIds }
        }
      })
    : [];
  const stockByKey = new Map(
    stockRows.map((s) => [`${s.productId}:${s.locationId}`, s])
  );
  const data = rows.map((r) => {
    const issued = r.materialIssues.reduce((s, i) => s + Number(i.issuedQuantity || 0), 0);
    const warehouseId = workflow.resolveMaterialWarehouseId(order, r);
    const live = warehouseId ? stockByKey.get(`${r.componentId}:${warehouseId}`) : null;
    const stockResolved = Boolean(warehouseId);
    return {
      id: r.id,
      reservationId: r.id,
      productId: r.componentId,
      productName: r.componentName,
      sku: r.component?.sku,
      unit: r.component?.stockUnitName,
      requiredQty: r.requiredQuantity,
      normalQty: Number(r.normalQuantity || 0) || Number(r.requiredQuantity || 0),
      expectedDamageQty: Number(r.expectedDamageQuantity || 0),
      reservedQty: r.reservedQuantity,
      issuedQty: issued,
      consumedQty: r.usageRecorded ? Number(r.actualConsumedQuantity || 0) : 0,
      damagedQty: r.usageRecorded ? Number(r.actualDamagedQuantity || 0) : 0,
      actualNormalVariance: r.usageRecorded
        ? workflow.roundMfgQty(Number(r.actualConsumedQuantity || 0) - Number(r.normalQuantity || r.requiredQuantity || 0))
        : null,
      actualDamageVariance: r.usageRecorded
        ? workflow.roundMfgQty(Number(r.actualDamagedQuantity || 0) - Number(r.expectedDamageQuantity || 0))
        : null,
      usageRecorded: Boolean(r.usageRecorded),
      remainingQty: Math.max(0, Number(r.requiredQuantity) - issued),
      availableQty: stockResolved ? Number(live?.availableStock || 0) : null,
      onHandQty: stockResolved ? Number(live?.currentStock || 0) : null,
      shortageQty: r.shortageQuantity,
      warehouseId: warehouseId || null,
      stockResolved,
      stockError: stockResolved ? null : workflow.SOURCE_WAREHOUSE_STOCK_MISSING,
      status: r.status,
      batches: r.materialIssues.map((i) => i.batchNumber).filter(Boolean)
    };
  });
  return ok(res, data);
});

const orderOperations = wrap(async (req, res) => {
  const rows = await prisma.manufacturingWorkOrder.findMany({
    where: { productionOrderId: req.params.id, companyId: req.mfg.companyId },
    include: { workCenter: true },
    orderBy: { sequence: 'asc' }
  });
  return ok(
    res,
    rows.map((r) => ({
      id: r.id,
      sequence: r.sequence,
      name: r.operationName,
      operationName: r.operationName,
      workCenterId: r.workCenterId,
      workCenterName: r.workCenter?.name,
      machineId: r.machineId,
      status: r.status,
      plannedQuantity: r.plannedQuantity,
      completedQuantity: r.completedQuantity,
      rejectedQuantity: r.rejectedQuantity,
      scrapQuantity: r.scrapQuantity,
      startTime: r.startTime,
      endTime: r.endTime,
      downtime: r.downtime,
      notes: r.notes
    }))
  );
});

const orderCosting = wrap(async (req, res) => {
  const costing = require('../services/mfgCostingService');
  const { snapshot } = await costing.buildWorkOrderCosting(prisma, req.mfg.companyId, req.params.id, { persist: true });
  return ok(res, {
    ...snapshot,
    plannedCost: snapshot.plannedCost,
    actualCost: snapshot.actualCost,
    variance: snapshot.variance,
    unitProductionCost: snapshot.unitCost,
    materialCost: snapshot.materialCost,
    laborCost: snapshot.labourCost,
    machineCost: snapshot.machineCost,
    overhead: snapshot.overhead,
    additionalCost: snapshot.additionalCost,
    totalCost: snapshot.actualCost,
    unitCost: snapshot.unitCost
  });
});

const workOrderAction = (action) =>
  wrap(async (req, res) => {
    const wo = await prisma.manufacturingWorkOrder.findFirst({
      where: { id: req.params.id, companyId: req.mfg.companyId }
    });
    if (!wo) return fail(res, 404, 'Work order not found');
    const data = { updatedBy: req.mfg.userId };
    if (action === 'start' || action === 'resume') {
      data.status = 'In Progress';
      data.startTime = wo.startTime || new Date();
    } else if (action === 'pause') {
      data.status = 'Paused';
      data.notes = req.body?.reason || wo.notes;
    } else if (action === 'complete') {
      data.status = 'Completed';
      data.endTime = new Date();
      data.completedQuantity = toNum(req.body?.completedQuantity, wo.plannedQuantity);
    } else if (action === 'report') {
      const siblings = await prisma.manufacturingWorkOrder.findMany({
        where: { productionOrderId: wo.productionOrderId, companyId: req.mfg.companyId }
      });
      const previous = [...siblings]
        .filter((row) => row.id !== wo.id && Number(row.sequence || 0) < Number(wo.sequence || 0))
        .sort((a, b) => Number(b.sequence || 0) - Number(a.sequence || 0))[0];
      const incoming = {
        completedQuantity: toNum(req.body?.goodQuantity ?? req.body?.completedQuantity, wo.completedQuantity),
        scrapQuantity: toNum(req.body?.scrapQuantity, wo.scrapQuantity),
        rejectedQuantity: toNum(req.body?.rejectedQuantity, wo.rejectedQuantity),
        downtime: toNum(req.body?.downtime, wo.downtime)
      };
      const report = workflow.resolveOperationReport(incoming, previous);
      data.completedQuantity = report.completedQuantity;
      data.scrapQuantity = report.scrapQuantity;
      data.rejectedQuantity = report.rejectedQuantity;
      data.downtime = report.downtime;
      if (req.body?.employeeId) data.employeeId = emptyToNull(req.body.employeeId);
      if (req.body?.machineId) data.machineId = emptyToNull(req.body.machineId);
      if (req.body?.notes) data.notes = emptyToNull(req.body.notes);
      if (workflow.isOperationReportComplete(report, wo.plannedQuantity)) {
        data.status = 'Completed';
        data.endTime = new Date();
      } else {
        data.status = 'In Progress';
      }
    }
    const updated = await prisma.manufacturingWorkOrder.update({
      where: { id: wo.id },
      data,
      include: {
        productionOrder: { select: { id: true, orderNumber: true } },
        workCenter: { select: { id: true, name: true } }
      }
    });
    if (updated.productionOrderId && (action === 'start' || action === 'complete' || action === 'report')) {
      const siblings = await prisma.manufacturingWorkOrder.findMany({
        where: { productionOrderId: updated.productionOrderId }
      });
      const done = siblings.filter((s) => s.status === 'Completed').length;
      const anyRunning = siblings.some((s) => s.status === 'In Progress');
      const parent = await prisma.manufacturingProductionOrder.findUnique({
        where: { id: updated.productionOrderId },
        include: { materialReservations: { include: { materialIssues: true } } }
      });
      if (!parent) return ok(res, serializeRow('work-orders', updated));
      const rolled = workflow.rollupOrderFromWorkOrders(parent, siblings);
      const ready = workflow.shopFloorCompletionReady(
        { ...parent, ...rolled },
        siblings,
        parent.materialReservations || []
      );
      const preserveStatus = ['Completed', 'Closed', 'Cancelled', 'Partially Completed', 'Closed Short'].includes(parent.status);
      let status = preserveStatus ? parent.status : (anyRunning || action === 'start' ? 'In Progress' : parent.status);
      if (ready && !['Closed', 'Cancelled', 'Closed Short'].includes(parent.status)) {
        status = workflow.assertTransition(parent.status, 'Completed');
      }
      const patch = {
        status,
        updatedBy: req.mfg.userId
      };
      if (!preserveStatus || status === 'Completed') {
        patch.progress = siblings.length ? (done / siblings.length) * 100 : 0;
      }
      if (action === 'report' || action === 'complete' || status === 'Completed') {
        Object.assign(patch, rolled);
      }
      if (status === 'Completed' && parent.status !== 'Completed') {
        patch.actualEndDate = parent.actualEndDate || new Date();
      }
      // When shop-floor ops finish the order, also receive FG into warehouse
      // (otherwise status becomes Completed with inventoryPosted=false).
      const fgQty = Number(rolled.producedQuantity || 0) - Number(parent.producedQuantity || 0);
      const shouldReceiveFg =
        status === 'Completed' &&
        !parent.inventoryPosted &&
        fgQty > 0 &&
        Boolean(parent.finishedGoodsWarehouseId || parent.locationId);
      if (shouldReceiveFg) {
        patch.inventoryPosted = true;
        patch.finishedGoodsWarehouseId =
          parent.finishedGoodsWarehouseId || parent.locationId;
      }
      await prisma.$transaction(async (tx) => {
        if (shouldReceiveFg) {
          const costing = require('../services/mfgCostingService');
          await costing.absorbCurrentCosts(tx, req.mfg.companyId, req.mfg.userId, parent.id);
          const fullParent = await loadOrder(req.mfg.companyId, parent.id).catch(() => parent);
          const { unitCost, costBasis } = await workflow.productionReceiptCost(
            tx, req.mfg.companyId, fullParent, fgQty, Math.max(parent.plannedQuantity, rolled.producedQuantity)
          );
          await costing.capitalizeReceipt(tx, req.mfg.companyId, parent.id, fgQty, true);
          await workflow.postStockIn(tx, {
            companyId: req.mfg.companyId,
            productId: parent.productId,
            locationId: parent.finishedGoodsWarehouseId || parent.locationId,
            qty: fgQty,
            productName: parent.productName,
            createdBy: req.mfg.userId,
            reference: parent.orderNumber || parent.id,
            reason: 'Production Receipt',
            fifo: { kind: 'finished', productionKey: parent.orderNumber || parent.id },
            notes: `Finished goods received against ${parent.orderNumber || parent.id}. Cost basis: ${costBasis}.`,
            unitCost
          });
          if (unitCost != null && Number.isFinite(unitCost) && unitCost > 0 &&
              !await tx.inventoryFifoCutover.findUnique({ where: { companyId: req.mfg.companyId } })) {
            await tx.product.update({
              where: { id: parent.productId },
              data: { costPrice: unitCost }
            }).catch(() => null);
          }
          await workflow.releaseRemainingReservations(tx, parent, req.mfg.companyId);
          await tx.manufacturingWIP.updateMany({
            where: { productionOrderId: parent.id, status: 'InProgress' },
            data: { status: 'Completed', updatedBy: req.mfg.userId }
          });
        }
        await tx.manufacturingProductionOrder.update({
          where: { id: updated.productionOrderId },
          data: patch
        });
        if (status !== parent.status) {
          await workflow.recordHistory(tx, {
            entityType: 'production-order',
            entityId: parent.id,
            fromStatus: parent.status,
            toStatus: status,
            reason: status === 'Completed'
              ? 'All operations complete and planned quantity produced'
              : undefined,
            createdBy: req.mfg.userId,
            companyId: req.mfg.companyId
          });
        }
      });
    }
    return ok(res, serializeRow('work-orders', updated));
  });

const productDefaults = wrap(async (req, res) => {
  const product = await requireProduct(req.mfg.companyId, req.query.productId);
  const qty = toNum(req.query.quantity, 1);
  const [bom, routing, settings] = await Promise.all([
    prisma.manufacturingBOM.findFirst({
      where: { companyId: req.mfg.companyId, productId: product.id, status: { in: ['Active', 'Draft'] } },
      include: { components: true },
      orderBy: [{ isDefault: 'desc' }, { status: 'asc' }, { updatedAt: 'desc' }]
    }),
    prisma.manufacturingRouting.findFirst({
      where: { companyId: req.mfg.companyId, productId: product.id, status: { in: ['Active', 'Draft'] } },
      include: { operations: { include: { workCenter: true } } },
      orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }]
    }),
    prisma.manufacturingSetting.findUnique({ where: { companyId: req.mfg.companyId } })
  ]);
  const explosion = (bom?.components || []).map((c) => ({
    productId: c.componentId,
    productName: c.componentName,
    unit: c.unitOfMeasure,
    bomQty: c.quantity,
    scrapPct: c.scrapPercentage,
    expectedDamageMode: c.expectedDamageMode,
    expectedDamageQty: c.expectedDamageQty,
    ...(() => {
      const req = workflow.componentRequirement(c, qty, bom?.quantity || 1);
      return {
        normalQty: req.normalQuantity,
        expectedDamageRequirement: req.expectedDamageQuantity,
        requiredQty: req.totalQuantity
      };
    })(),
    estimatedCost: Number(c.estimatedCost || 0) * qty
  }));
  return ok(res, {
    product,
    bom,
    routing,
    settings: settings?.settings || {},
    explosion,
    unit: product.stockUnitName || 'pcs'
  });
});

/** Defaults for New Job Card when a Work Order is picked: ops, BOM items, QI. */
const jobCardDefaults = wrap(async (req, res) => {
  const workOrderId = String(req.query.workOrderId || req.query.productionOrderId || '');
  if (!workOrderId) return fail(res, 400, 'Work Order is required');
  const order = await loadOrder(req.mfg.companyId, workOrderId);
  const qty = toNum(req.query.quantity, order.plannedQuantity || 1);
  const sourceWh = emptyToNull(order.sourceWarehouseId) || emptyToNull(order.locationId);

  let operations = (order.routing?.operations || [])
    .slice()
    .sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0))
    .map((op) => ({
      name: op.operationName,
      sequence: op.sequence,
      workCenterId: op.workCenterId || null,
      workCenterName: op.workCenter?.name || null,
      machineId: op.machineId || null,
      timeRequired: Number(op.setupTime || 0) + Number(op.runTime || 0)
    }));
  if (!operations.length) {
    const bomOps = Array.isArray(order.bom?.operations) ? order.bom.operations : [];
    operations = bomOps
      .map((op, idx) => ({
        name: op.operation || op.operationName || op.name,
        sequence: Number(op.sequence || idx + 1),
        workCenterId: op.workCenterId || null,
        workCenterName: op.workCenterName || null,
        machineId: op.machineId || null,
        timeRequired: Number(op.timeInMins || op.timeRequired || op.setupTime || 0) + Number(op.runTime || 0)
      }))
      .filter((op) => op.name);
  }
  if (!operations.length) {
    operations = [{ name: 'Manufacture', sequence: 1, workCenterId: null, workCenterName: null, machineId: null, timeRequired: 0 }];
  }

  // Prefer reservations (post-release); else explode BOM components.
  let items = (order.materialReservations || []).map((r) => ({
    itemCode: r.componentId,
    itemName: r.componentName,
    uom: r.component?.stockUnitName || 'Nos',
    sourceWarehouse: emptyToNull(r.locationId) || sourceWh,
    requiredQty: Number(r.requiredQuantity || 0),
    normalQty: Number(r.normalQuantity || r.requiredQuantity || 0),
    expectedDamageQty: Number(r.expectedDamageQuantity || 0),
    transferredQty: 0,
    consumedQty: Number(r.actualConsumedQuantity || 0),
    damagedQty: Number(r.actualDamagedQuantity || 0)
  }));
  if (!items.length && order.bom?.components?.length) {
    items = order.bom.components.map((c) => {
      const req = workflow.componentRequirement(c, qty, order.bom?.quantity || 1);
      return {
        itemCode: c.componentId,
        itemName: c.componentName,
        uom: c.unitOfMeasure || 'Nos',
        sourceWarehouse: sourceWh,
        requiredQty: req.totalQuantity,
        normalQty: req.normalQuantity,
        expectedDamageQty: req.expectedDamageQuantity,
        transferredQty: 0,
        consumedQty: 0,
        damagedQty: 0
      };
    });
  }

  const inspectionRequired = Boolean(order.bom?.inspectionRequired);
  const qualityInspectionTemplate =
    order.bom?.qualityInspectionTemplate || (inspectionRequired ? 'Required' : null);

  return ok(res, {
    workOrderId: order.id,
    orderNumber: order.orderNumber,
    productId: order.productId,
    productName: order.productName,
    bomId: order.bomId,
    plannedQuantity: order.plannedQuantity,
    stockUom: order.product?.stockUnitName || 'Nos',
    sourceWarehouseId: order.sourceWarehouseId,
    wipWarehouseId: order.wipWarehouseId || order.sourceWarehouseId,
    finishedGoodsWarehouseId: order.finishedGoodsWarehouseId,
    salesOrderReference: order.salesOrderReference || null,
    operations,
    defaultOperation: operations[0]?.name || 'Manufacture',
    defaultWorkCenterId: operations[0]?.workCenterId || null,
    items,
    inspectionRequired,
    qualityInspectionTemplate,
    qualityInspectionHint: inspectionRequired
      ? 'BOM requires quality inspection. Template is copied here; create the Quality Inspection after saving this Job Card.'
      : 'No quality inspection required on this BOM. Leave template blank unless you need one.'
  });
});

const productionCapacityOverview = wrap(async (req, res) => {
  const data = await productionCapacity.overview(prisma, req.mfg.companyId, req.query);
  return ok(res, data);
});

const productionCapacityCalculate = wrap(async (req, res) => {
  const data = await productionCapacity.calculate(prisma, req.mfg.companyId, {
    ...req.query,
    ...(req.body || {})
  });
  return ok(res, data);
});

const explodeBom = wrap(async (req, res) => {
  const bom = await prisma.manufacturingBOM.findFirst({
    where: { id: req.params.id, companyId: req.mfg.companyId },
    include: { components: true }
  });
  if (!bom) return fail(res, 404, 'BOM not found');
  const qty = toNum(req.query.quantity || req.body?.quantity, 1);
  return ok(
    res,
    (bom.components || []).map((c) => ({
      productId: c.componentId,
      productName: c.componentName,
      unit: c.unitOfMeasure,
      bomQty: c.quantity,
      scrapPct: c.scrapPercentage,
      expectedDamageMode: c.expectedDamageMode,
      expectedDamageQty: c.expectedDamageQty,
      ...(() => {
        const req = workflow.componentRequirement(c, qty, bom.quantity || 1);
        return {
          normalQty: req.normalQuantity,
          expectedDamageRequirement: req.expectedDamageQuantity,
          requiredQty: req.totalQuantity
        };
      })(),
      estimatedCost: Number(c.estimatedCost || 0) * qty
    }))
  );
});

const orderHistory = wrap(async (req, res) => {
  if (!prisma.manufacturingStatusHistory) return ok(res, []);
  const rows = await prisma.manufacturingStatusHistory.findMany({
    where: { companyId: req.mfg.companyId, entityType: 'production-order', entityId: req.params.id },
    orderBy: { createdAt: 'asc' }
  });
  return ok(res, rows);
});

const issueMaterials = wrap(async (req, res) => {
  const { companyId, userId } = req.mfg;
  const order = await loadOrder(companyId, req.params.id || req.body.productionOrderId);
  if (['Draft', 'Closed', 'Cancelled', 'Closed Short'].includes(order.status)) {
    return fail(res, 400, `Cannot issue materials for an order in ${order.status} status`);
  }
  const settings = await workflow.companySettings(prisma, companyId);
  const defaultLocation = emptyToNull(req.body?.fromLocationId)
    || emptyToNull(order.sourceWarehouseId)
    || emptyToNull(order.locationId);
  let lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
  if (!lines.length) {
    lines = (order.materialReservations || []).map((r) => {
      const issued = (r.materialIssues || []).reduce((s, i) => s + Number(i.issuedQuantity || 0), 0);
      return {
        reservationId: r.id,
        componentId: r.componentId,
        issuedQuantity: Math.max(0, Number(r.requiredQuantity || 0) - issued),
        fromLocationId: workflow.resolveMaterialWarehouseId(order, r) || defaultLocation
      };
    }).filter((l) => Number(l.issuedQuantity) > 0);
  }
  if (!lines.length) return fail(res, 400, 'No material lines to issue');
  const created = await prisma.$transaction(async (tx) => {
    const rows = [];
    for (const line of lines) {
      const qty = toNum(line.issuedQuantity || line.quantity);
      if (qty <= 0) continue;
      const reservation = (order.materialReservations || []).find(
        (r) => r.id === line.reservationId || r.componentId === (line.componentId || line.productId)
      );
      const product = await requireProduct(companyId, line.componentId || line.productId || reservation?.componentId);
      const fromLocationId = emptyToNull(line.fromLocationId)
        || workflow.resolveMaterialWarehouseId(order, reservation)
        || defaultLocation;
      if (!fromLocationId) {
        const err = new Error(`Source warehouse is required to issue ${product.name}`);
        err.status = 400;
        throw err;
      }
      const stockRow = await tx.productStock.findUnique({
        where: { productId_locationId: { productId: product.id, locationId: fromLocationId } }
      });
      const onHand = Number(stockRow?.currentStock || 0);
      const reservedNow = Number(stockRow?.reservedStock || 0);
      const allowNegative = Boolean(settings.allowNegativeInventory);
      if (!allowNegative && qty > onHand) {
        const err = new Error(
          `Insufficient stock for ${product.name} at this location. On hand: ${onHand}, Required: ${qty}. Reduce Issue Now to ${onHand} or receive stock first.`
        );
        err.status = 400;
        throw err;
      }
      const posted = await workflow.postStockOut(tx, {
        companyId,
        productId: product.id,
        locationId: fromLocationId,
        qty,
        productName: product.name,
        reservedQty: Math.min(qty, reservedNow),
        allowNegative,
        createdBy: userId,
        reference: order.orderNumber || order.id,
        reason: 'Production Issue (Material Issue)',
        notes: `Material issue: ${product.name}`,
        unitCost: product.costPrice != null ? Number(product.costPrice) : undefined,
        accountingReasonKey: 'production_issue'
      });
      const postedQty = Number(posted?.quantity || 0);
      if (postedQty <= 0) {
        const err = new Error(`Could not post stock for ${product.name} (qty ${qty}). Check UOM / quantity.`);
        err.status = 400;
        throw err;
      }
      const row = await tx.manufacturingMaterialIssue.create({
        data: {
          issueNumber: await nextNumber(tx.manufacturingMaterialIssue, 'issueNumber', 'ISS', companyId),
          reservationId: reservation?.id || null,
          productionOrderId: order.id,
          componentId: product.id,
          componentName: product.name,
          issuedQuantity: postedQty,
          unitOfMeasure: line.unitOfMeasure || product.stockUnitName || 'pcs',
          fromLocationId,
          toLocationId: order.wipWarehouseId || fromLocationId,
          issueDate: toDate(req.body?.issueDate, new Date()),
          status: 'Issued',
          batchNumber: emptyToNull(line.batchNumber),
          inventoryPosted: true,
          notes: emptyToNull(line.notes || req.body?.notes),
          createdBy: userId,
          companyId
        }
      });
      if (reservation) {
        const already =
          (reservation.materialIssues || []).reduce((s, i) => s + Number(i.issuedQuantity || 0), 0) +
          postedQty;
        await tx.manufacturingMaterialReservation.update({
          where: { id: reservation.id },
          data: {
            status: already + 1e-9 >= Number(reservation.requiredQuantity || 0) ? 'Completed' : 'PartiallyReserved'
          }
        });
      }
      rows.push(row);
    }
    if (!['In Progress', 'Completed', 'Closed'].includes(order.status)) {
      await tx.manufacturingProductionOrder.update({
        where: { id: order.id },
        data: { status: order.status === 'Released' ? 'Released' : order.status, updatedBy: userId }
      });
    }
    await workflow.recordHistory(tx, {
      entityType: 'production-order',
      entityId: order.id,
      fromStatus: order.status,
      toStatus: order.status,
      reason: `Issued ${rows.length} material line(s)`,
      createdBy: userId,
      companyId
    });

    // Push issued qty onto Job Card lines (Transferred + Consumed). No cross-UOM header total.
    const allIssues = await tx.manufacturingMaterialIssue.findMany({
      where: { productionOrderId: order.id, companyId },
      select: {
        componentId: true,
        issuedQuantity: true,
        componentName: true,
        unitOfMeasure: true
      }
    });
    const issuedByProduct = new Map();
    for (const iss of allIssues) {
      const prev = issuedByProduct.get(iss.componentId) || { qty: 0, uom: null, name: null };
      issuedByProduct.set(iss.componentId, {
        qty: prev.qty + Number(iss.issuedQuantity || 0),
        uom: iss.unitOfMeasure || prev.uom || 'Nos',
        name: iss.componentName || prev.name
      });
    }
    const jobCards = await tx.manufacturingWorkOrder.findMany({
      where: { productionOrderId: order.id, companyId }
    });
    for (const jc of jobCards) {
      const items = Array.isArray(jc.items) ? jc.items.map((item) => ({ ...item })) : [];
      for (const item of items) {
        const code = item.itemCode || item.componentId || item.productId;
        const hit = issuedByProduct.get(code);
        const qty = Number(hit?.qty || 0);
        item.transferredQty = qty;
        // Issued is not actual consumption. Actual consumed / damaged are recorded separately.
        if (!item.usageRecorded) {
          item.consumedQty = Number(item.consumedQty || 0);
          item.damagedQty = Number(item.damagedQty || 0);
        }
        if (!item.uom) item.uom = hit?.uom || item.unitOfMeasure || 'Nos';
      }
      for (const [componentId, hit] of issuedByProduct.entries()) {
        if (items.some((item) => (item.itemCode || item.componentId) === componentId)) continue;
        items.push({
          itemCode: componentId,
          itemName: hit.name,
          uom: hit.uom || 'Nos',
          requiredQty: hit.qty,
          transferredQty: hit.qty,
          consumedQty: 0,
          damagedQty: 0,
          sourceWarehouse: defaultLocation
        });
      }
      await tx.manufacturingWorkOrder.update({
        where: { id: jc.id },
        data: {
          items,
          transferredQty: 0,
          updatedBy: userId
        }
      });
    }

    return rows;
  });
  return ok(res, created);
});

const completionReport = wrap(async (req, res) => {
  const order = await loadOrder(req.mfg.companyId, req.params.id);
  const bomQty = order.bom?.quantity || 1;
  const reservations = order.materialReservations || [];
  const rows = (reservations.length ? reservations : (order.bom?.components || []).map((c) => ({
    componentId: c.componentId,
    componentName: c.componentName,
    component: c.component,
    requiredQuantity: workflow.requiredComponentQty(c, order.plannedQuantity, bomQty),
    ...(() => {
      const req = workflow.componentRequirement(c, order.plannedQuantity, bomQty);
      return { normalQuantity: req.normalQuantity, expectedDamageQuantity: req.expectedDamageQuantity };
    })(),
    actualConsumedQuantity: 0,
    actualDamagedQuantity: 0,
    usageRecorded: false,
    materialIssues: [],
    unitOfMeasure: c.unitOfMeasure
  }))).map((r) => {
    const issued = (r.materialIssues || []).reduce((s, i) => s + Number(i.issuedQuantity || 0), 0);
    const breakdown = workflow.reservationBreakdown(
      r,
      (order.bom?.components || []).find((c) => c.componentId === r.componentId),
      order.plannedQuantity,
      bomQty
    );
    return {
      reservationId: r.id || null,
      productId: r.componentId,
      productName: r.componentName,
      unit: r.component?.stockUnitName || r.unitOfMeasure || '',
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
  return ok(res, {
    orderId: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    plannedQuantity: order.plannedQuantity,
    producedQuantity: order.producedQuantity,
    processLossQty: order.scrapQuantity,
    materials: rows
  });
});

const recordMaterialUsage = wrap(async (req, res) => {
  const { companyId, userId } = req.mfg;
  const order = await loadOrder(companyId, req.params.id || req.body.productionOrderId);
  if (['Draft', 'Planned', 'Cancelled', 'Closed'].includes(order.status)) {
    return fail(res, 400, `Cannot record material usage for an order in ${order.status} status`);
  }
  const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
  if (!lines.length) return fail(res, 400, 'Enter actual consumed and actual damaged quantities');
  const updated = await prisma.$transaction(async (tx) => {
    const saved = [];
    for (const line of lines) {
      const reservation = (order.materialReservations || []).find(
        (r) => r.id === line.reservationId || r.componentId === (line.componentId || line.productId)
      );
      if (!reservation) {
        const err = new Error('Material reservation not found for this work order');
        err.status = 400;
        throw err;
      }
      const issued = (reservation.materialIssues || []).reduce((s, i) => s + Number(i.issuedQuantity || 0), 0);
      const usage = workflow.assertActualUsage({
        actualConsumedQuantity: line.actualConsumedQuantity ?? line.actualNormal,
        actualDamagedQuantity: line.actualDamagedQuantity ?? line.actualDamage,
        issuedQuantity: issued,
        componentName: reservation.componentName
      });
      const row = await tx.manufacturingMaterialReservation.update({
        where: { id: reservation.id },
        data: {
          actualConsumedQuantity: usage.consumed,
          actualDamagedQuantity: usage.damaged,
          usageRecorded: true,
          updatedBy: userId
        }
      });
      await tx.manufacturingScrap.deleteMany({
        where: {
          productionOrderId: order.id,
          companyId,
          materialId: reservation.componentId,
          inventoryPosted: false,
          reason: 'Actual raw material damage'
        }
      });
      if (usage.damaged > 0) {
        const product = await requireProduct(companyId, reservation.componentId);
        await tx.manufacturingScrap.create({
          data: {
            scrapNumber: await nextNumber(tx.manufacturingScrap, 'scrapNumber', 'SCR', companyId),
            productionOrderId: order.id,
            productId: product.id,
            productName: product.name,
            materialId: product.id,
            materialName: product.name,
            quantity: usage.damaged,
            unitOfMeasure: product.stockUnitName || reservation.component?.stockUnitName || 'pcs',
            reason: 'Actual raw material damage',
            scrapDate: new Date(),
            cost: Number(product.costPrice || 0) * usage.damaged,
            recoverable: false,
            inventoryPosted: false,
            notes: 'Recorded actual raw-material damage. Stock was already posted on material issue.',
            createdBy: userId,
            companyId
          }
        });
      }
      saved.push(row);
    }

    const reservations = await tx.manufacturingMaterialReservation.findMany({
      where: { productionOrderId: order.id, companyId }
    });
    const usageByProduct = new Map(reservations.map((r) => [r.componentId, r]));
    const jobCards = await tx.manufacturingWorkOrder.findMany({
      where: { productionOrderId: order.id, companyId }
    });
    for (const jc of jobCards) {
      const items = Array.isArray(jc.items) ? jc.items.map((item) => ({ ...item })) : [];
      for (const item of items) {
        const hit = usageByProduct.get(item.itemCode || item.componentId || item.productId);
        if (!hit?.usageRecorded) continue;
        item.consumedQty = Number(hit.actualConsumedQuantity || 0);
        item.damagedQty = Number(hit.actualDamagedQuantity || 0);
        item.usageRecorded = true;
      }
      await tx.manufacturingWorkOrder.update({
        where: { id: jc.id },
        data: { items, updatedBy: userId }
      });
    }

    await workflow.recordHistory(tx, {
      entityType: 'production-order',
      entityId: order.id,
      fromStatus: order.status,
      toStatus: order.status,
      reason: 'Recorded actual consumed and actual damaged quantities',
      createdBy: userId,
      companyId
    });
    const costing = require('../services/mfgCostingService');
    await costing.buildWorkOrderCosting(tx, companyId, order.id, { persist: true });
    return saved;
  });
  return ok(res, updated);
});

const recordScrap = wrap(async (req, res) => {
  const { companyId, userId } = req.mfg;
  const order = await loadOrder(companyId, req.params.id || req.body.productionOrderId);
  const lines = Array.isArray(req.body?.lines) ? req.body.lines : [req.body];
  const created = await prisma.$transaction(async (tx) => {
    const rows = [];
    let scrapQty = Number(order.scrapQuantity || 0);
    for (const line of lines) {
      const qty = toNum(line.quantity);
      if (qty <= 0) continue;
      const product = await requireProduct(companyId, line.productId || line.materialId || order.productId);
      const row = await tx.manufacturingScrap.create({
        data: {
          scrapNumber: await nextNumber(tx.manufacturingScrap, 'scrapNumber', 'SCR', companyId),
          productionOrderId: order.id,
          workOrderId: emptyToNull(line.workOrderId),
          productId: product.id,
          productName: product.name,
          materialId: emptyToNull(line.materialId) || product.id,
          materialName: emptyToNull(line.materialName) || product.name,
          quantity: qty,
          unitOfMeasure: line.unitOfMeasure || product.stockUnitName || 'pcs',
          reason: emptyToNull(line.reason || req.body?.reason),
          workCenterId: emptyToNull(line.workCenterId),
          machineId: emptyToNull(line.machineId),
          operatorId: emptyToNull(line.operatorId),
          scrapDate: toDate(line.scrapDate || req.body?.scrapDate, new Date()),
          cost: toNum(line.cost, Number(product.costPrice || 0) * qty),
          recoverable: Boolean(line.recoverable),
          notes: emptyToNull(line.notes),
          createdBy: userId,
          companyId
        }
      });
      scrapQty += qty;
      rows.push(row);
    }
    await tx.manufacturingProductionOrder.update({
      where: { id: order.id },
      data: { scrapQuantity: scrapQty, updatedBy: userId }
    });
    return rows;
  });
  return ok(res, created);
});

const recordByproducts = wrap(async (req, res) => {
  const { companyId, userId } = req.mfg;
  const order = await loadOrder(companyId, req.params.id || req.body.productionOrderId);
  const lines = Array.isArray(req.body?.lines) ? req.body.lines : [req.body];
  const created = await prisma.$transaction(async (tx) => {
    const rows = [];
    for (const line of lines) {
      const qty = toNum(line.quantity);
      if (qty <= 0) continue;
      const product = await requireProduct(companyId, line.productId);
      const locationId = emptyToNull(line.locationId || line.warehouseId) || order.finishedGoodsWarehouseId || order.locationId;
      if (locationId) {
        await workflow.postStockIn(tx, {
          companyId,
          productId: product.id,
          locationId,
          qty,
          productName: product.name,
          createdBy: userId,
          reference: order.orderNumber || order.id,
          reason: 'Production Receipt (By-Product)',
          unitCost: product.costPrice != null ? Number(product.costPrice) : undefined
        });
      }
      rows.push(
        await tx.manufacturingByProduct.create({
          data: {
            productionOrderId: order.id,
            productId: product.id,
            productName: product.name,
            quantity: qty,
            unitOfMeasure: line.unitOfMeasure || product.stockUnitName || 'pcs',
            locationId,
            receivedDate: toDate(line.receivedDate, new Date()),
            costAllocation: toNum(line.costAllocation),
            batchNumber: emptyToNull(line.batchNumber),
            inventoryPosted: Boolean(locationId),
            notes: emptyToNull(line.notes),
            createdBy: userId,
            companyId
          }
        })
      );
    }
    return rows;
  });
  return ok(res, created);
});

const recordOutput = wrap(async (req, res) => {
  req.body = req.body || {};
  return completeOrder(req, res);
});

const dashboard = wrap(async (req, res) => {
  const { companyId } = req.mfg;
  const locationId = emptyToNull(req.query.locationId);
  const where = { companyId };
  if (locationId) where.locationId = locationId;
  const now = new Date();
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const daysAgo14 = new Date(now);
  daysAgo14.setDate(daysAgo14.getDate() - 13);
  daysAgo14.setHours(0, 0, 0, 0);
  const monthsAgo11 = new Date(now.getFullYear(), now.getMonth() - 11, 1);

  const [
    orders,
    chartOrders,
    todayOrders,
    monthOrders,
    scraps,
    reworks,
    inspections,
    machines,
    shortages,
    boms,
    jobCards,
    materialIssues
  ] = await Promise.all([
    prisma.manufacturingProductionOrder.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 20
    }),
    prisma.manufacturingProductionOrder.findMany({
      where: {
        ...where,
        OR: [{ createdAt: { gte: monthsAgo11 } }, { startDate: { gte: monthsAgo11 } }]
      },
      select: {
        id: true,
        productId: true,
        productName: true,
        plannedQuantity: true,
        producedQuantity: true,
        remainingQuantity: true,
        status: true,
        startDate: true,
        dueDate: true,
        createdAt: true,
        actualEndDate: true,
        locationId: true,
        location: { select: { id: true, name: true } }
      },
      take: 2000
    }),
    prisma.manufacturingProductionOrder.aggregate({
      where: { ...where, actualEndDate: { gte: startOfDay } },
      _sum: { producedQuantity: true }
    }),
    prisma.manufacturingProductionOrder.aggregate({
      where: { ...where, actualEndDate: { gte: startOfMonth } },
      _sum: { producedQuantity: true }
    }),
    prisma.manufacturingScrap.aggregate({ where: { companyId }, _sum: { quantity: true } }),
    prisma.manufacturingRework.aggregate({ where: { companyId }, _sum: { quantity: true } }),
    prisma.manufacturingQualityInspection.groupBy({
      by: ['result'],
      where: { companyId },
      _count: { _all: true }
    }),
    prisma.manufacturingMachine.findMany({ where: { companyId } }),
    prisma.manufacturingMaterialReservation.findMany({
      where: { companyId, shortageQuantity: { gt: 0 } },
      select: {
        componentId: true,
        componentName: true,
        shortageQuantity: true,
        requiredQuantity: true
      },
      take: 200
    }),
    prisma.manufacturingBOM.groupBy({
      by: ['status'],
      where: { companyId },
      _count: { _all: true }
    }),
    prisma.manufacturingWorkOrder.groupBy({
      by: ['status'],
      where: { companyId },
      _count: { _all: true }
    }),
    prisma.manufacturingMaterialIssue
      .findMany({
        where: { companyId, createdAt: { gte: monthsAgo11 } },
        select: { componentName: true, issuedQuantity: true, createdAt: true },
        take: 500
      })
      .catch(() => [])
  ]);

  const allOrders = chartOrders.length ? chartOrders : orders;
  const countBy = (status) => allOrders.filter((o) => o.status === status).length;
  const inspectionCount = (result) => inspections.find((i) => i.result === result)?._count?._all || 0;
  const machineStatus = (status) => machines.filter((m) => m.currentStatus === status).length;
  const planned = allOrders.reduce((s, o) => s + Number(o.plannedQuantity || 0), 0);
  const actual = allOrders.reduce((s, o) => s + Number(o.producedQuantity || 0), 0);

  // Daily planned vs produced (last 14 days)
  const dailyMap = new Map();
  for (let i = 0; i < 14; i += 1) {
    const d = new Date(daysAgo14);
    d.setDate(daysAgo14.getDate() + i);
    const key = d.toISOString().slice(0, 10);
    dailyMap.set(key, {
      label: d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }),
      planned: 0,
      produced: 0,
      actual: 0
    });
  }
  for (const o of allOrders) {
    const startKey = o.startDate ? new Date(o.startDate).toISOString().slice(0, 10) : null;
    const endKey = o.actualEndDate
      ? new Date(o.actualEndDate).toISOString().slice(0, 10)
      : o.createdAt
        ? new Date(o.createdAt).toISOString().slice(0, 10)
        : null;
    if (startKey && dailyMap.has(startKey)) {
      dailyMap.get(startKey).planned += Number(o.plannedQuantity || 0);
    }
    if (endKey && dailyMap.has(endKey)) {
      dailyMap.get(endKey).produced += Number(o.producedQuantity || 0);
      dailyMap.get(endKey).actual += Number(o.producedQuantity || 0);
    }
  }
  const daily = [...dailyMap.values()];

  // Monthly planned vs produced (last 12 months)
  const monthlyMap = new Map();
  for (let i = 0; i < 12; i += 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - 11 + i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    monthlyMap.set(key, {
      label: d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit' }),
      planned: 0,
      produced: 0,
      actual: 0
    });
  }
  for (const o of allOrders) {
    const start = o.startDate || o.createdAt;
    if (start) {
      const d = new Date(start);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (monthlyMap.has(key)) monthlyMap.get(key).planned += Number(o.plannedQuantity || 0);
    }
    const end = o.actualEndDate || (['Completed', 'Closed'].includes(o.status) ? o.createdAt : null);
    if (end) {
      const d = new Date(end);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (monthlyMap.has(key)) {
        monthlyMap.get(key).produced += Number(o.producedQuantity || 0);
        monthlyMap.get(key).actual += Number(o.producedQuantity || 0);
      }
    }
  }
  const monthly = [...monthlyMap.values()];

  // By product
  const productMap = new Map();
  for (const o of allOrders) {
    const name = o.productName || 'Unknown';
    if (!productMap.has(name)) productMap.set(name, { label: name, value: 0, planned: 0 });
    const row = productMap.get(name);
    row.value += Number(o.producedQuantity || 0);
    row.planned += Number(o.plannedQuantity || 0);
  }
  const byProduct = [...productMap.values()]
    .sort((a, b) => b.value - a.value)
    .slice(0, 8)
    .map((r) => ({ label: r.label, value: Number(r.value.toFixed(2)), planned: Number(r.planned.toFixed(2)) }));

  // By branch / location
  const branchMap = new Map();
  for (const o of allOrders) {
    const name = o.location?.name || (o.locationId ? 'Location' : 'Unassigned');
    if (!branchMap.has(name)) branchMap.set(name, { label: name, value: 0 });
    branchMap.get(name).value += Number(o.producedQuantity || 0);
  }
  const byBranch = [...branchMap.values()]
    .sort((a, b) => b.value - a.value)
    .slice(0, 8)
    .map((r) => ({ label: r.label, value: Number(r.value.toFixed(2)) }));

  // Status breakdown for WO
  const statusOrder = [
    'Draft',
    'Planned',
    'Released',
    'In Progress',
    'Paused',
    'Completed',
    'Closed',
    'Cancelled',
    'Not Started',
    'In Process',
    'Stopped'
  ];
  const statusMap = new Map();
  for (const o of allOrders) {
    const s = o.status || 'Draft';
    statusMap.set(s, (statusMap.get(s) || 0) + 1);
  }
  const byStatus = [...statusMap.entries()]
    .sort((a, b) => statusOrder.indexOf(a[0]) - statusOrder.indexOf(b[0]))
    .map(([label, value]) => ({ label, value }));

  // Material consumption from issues
  const consumptionMap = new Map();
  for (const row of materialIssues || []) {
    const name = row.componentName || 'Material';
    consumptionMap.set(
      name,
      (consumptionMap.get(name) || 0) + Number(row.issuedQuantity || 0)
    );
  }
  const consumption = [...consumptionMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([label, value]) => ({ label, value: Number(value.toFixed(2)) }));

  // Shortages top list
  const shortageMap = new Map();
  for (const row of shortages || []) {
    const key = row.componentId || row.componentName || 'unknown';
    if (!shortageMap.has(key)) {
      shortageMap.set(key, {
        label: row.componentName || key,
        productName: row.componentName || key,
        shortageQty: 0,
        value: 0
      });
    }
    const entry = shortageMap.get(key);
    entry.shortageQty += Number(row.shortageQuantity || 0);
    entry.value += Number(row.shortageQuantity || 0);
  }
  const shortage = [...shortageMap.values()]
    .sort((a, b) => b.shortageQty - a.shortageQty)
    .slice(0, 8);

  const wipQty = allOrders
    .filter((o) => ['Released', 'In Progress', 'Paused', 'In Process'].includes(o.status))
    .reduce((s, o) => s + Number(o.remainingQuantity || o.plannedQuantity || 0), 0);
  const scrapQty = scraps._sum.quantity || 0;
  const totalInsp =
    inspectionCount('Passed') +
    inspectionCount('Failed') +
    inspectionCount('Rework') +
    inspectionCount('Scrap');
  const rejectionRate = totalInsp
    ? Number(
        (
          ((inspectionCount('Failed') + inspectionCount('Scrap')) / totalInsp) *
          100
        ).toFixed(1)
      )
    : 0;

  return ok(res, {
    kpis: {
      productionToday: todayOrders._sum.producedQuantity || 0,
      productionMonth: monthOrders._sum.producedQuantity || 0,
      plannedProduction: planned,
      actualProduction: actual,
      pendingOrders:
        countBy('Draft') + countBy('Planned') + countBy('Released') + countBy('Not Started'),
      inProgress: countBy('In Progress') + countBy('Released') + countBy('In Process') + countBy('Paused'),
      completed: countBy('Completed') + countBy('Closed'),
      delayed: allOrders.filter(
        (o) =>
          o.dueDate &&
          o.dueDate < now &&
          !['Completed', 'Closed', 'Cancelled'].includes(o.status)
      ).length,
      cancelled: countBy('Cancelled'),
      materialShortage: shortage.length,
      wipQty,
      finishedGoods: actual,
      scrap: scrapQty,
      rework: reworks._sum.quantity || 0,
      qualityRejections: inspectionCount('Failed') + inspectionCount('Scrap'),
      machineDowntime: 0,
      productionEfficiency: planned ? Number(((actual / planned) * 100).toFixed(1)) : 0,
      capacityUtilization: machines.length
        ? Number(((machineStatus('Running') / machines.length) * 100).toFixed(1))
        : 0,
      yield: planned ? Number(((actual / planned) * 100).toFixed(1)) : 0,
      oee: planned ? Number(((actual / planned) * 100).toFixed(1)) : 0,
      openWorkOrders: allOrders.filter((o) =>
        !['Completed', 'Closed', 'Cancelled'].includes(o.status)
      ).length,
      activeBoms: (boms || []).find((b) => b.status === 'Active')?._count?._all || 0,
      jobCardsOpen: (jobCards || [])
        .filter((j) => !['Completed', 'Cancelled', 'Submitted'].includes(j.status))
        .reduce((s, j) => s + (j._count?._all || 0), 0)
    },
    production: {
      plannedVsActual: [
        { label: 'All open + recent', planned: Number(planned.toFixed(2)), actual: Number(actual.toFixed(2)) },
        {
          label: 'This month',
          planned: Number(
            allOrders
              .filter((o) => {
                const d = o.startDate || o.createdAt;
                return d && new Date(d) >= startOfMonth;
              })
              .reduce((s, o) => s + Number(o.plannedQuantity || 0), 0)
              .toFixed(2)
          ),
          actual: Number(monthOrders._sum.producedQuantity || 0)
        }
      ],
      daily,
      monthly,
      byProduct,
      byBranch,
      byStatus
    },
    materials: {
      consumption,
      shortage,
      rawAvailability: consumption.slice(0, 5),
      wip: [{ label: 'WIP', value: Number(wipQty.toFixed(2)) }],
      finishedGoods: [{ label: 'Finished', value: Number(actual.toFixed(2)) }]
    },
    quality: {
      passed: inspectionCount('Passed'),
      failed: inspectionCount('Failed'),
      rework: inspectionCount('Rework'),
      scrap: inspectionCount('Scrap'),
      rejectionRate,
      byStatus: inspections.map((i) => ({ label: i.result || 'Unknown', value: i._count._all }))
    },
    machines: {
      utilization: machines.length
        ? Number(((machineStatus('Running') / machines.length) * 100).toFixed(1))
        : 0,
      downtime: 0,
      machinesRunning: machineStatus('Running'),
      machinesIdle: machineStatus('Idle'),
      machinesMaintenance: machineStatus('Maintenance'),
      statusChart: ['Running', 'Idle', 'Maintenance', 'Breakdown', 'Offline'].map((label) => ({
        label,
        value: machineStatus(label)
      }))
    },
    productionOrders: orders.map((o) =>
      serializeRow('production-orders', { ...o, goodQuantity: o.producedQuantity })
    )
  });
});

async function explodeRequirements(companyId, locationId) {
  const [orders, demands] = await Promise.all([
    prisma.manufacturingProductionOrder.findMany({
      where: {
        companyId,
        status: { in: ['Draft', 'Planned', 'Released', 'In Progress', 'Paused'] }
      },
      include: { bom: { include: { components: true } } }
    }),
    prisma.manufacturingDemand.findMany({
      where: { companyId, status: { in: ['Open', 'Planned'] } }
    })
  ]);
  const required = new Map();
  const add = (productId, name, qty) => {
    const prev = required.get(productId) || { productId, productName: name, materialName: name, required: 0 };
    prev.required += qty;
    required.set(productId, prev);
  };
  orders.forEach((order) => {
    (order.bom?.components || []).forEach((c) => {
      add(
        c.componentId,
        c.componentName,
        workflow.requiredComponentQty(c, order.plannedQuantity, order.bom?.quantity || 1)
      );
    });
  });
  demands.forEach((d) => add(d.productId, d.productName, Number(d.quantity)));
  const stocks = await stockMap(companyId, locationId);
  return [...required.values()].map((row) => {
    const st = stocks.get(row.productId) || { available: 0, reserved: 0 };
    const shortage = Math.max(0, row.required - st.available);
    return {
      ...row,
      materialId: row.productId,
      requiredQty: row.required,
      available: st.available,
      availableQty: st.available,
      reserved: st.reserved,
      reservedQty: st.reserved,
      incoming: 0,
      incomingQty: 0,
      shortage,
      shortageQty: shortage,
      suggestedPurchaseQty: shortage,
      suggestedProductionQty: 0
    };
  });
}

const runMrp = wrap(async (req, res) => {
  const items = await explodeRequirements(req.mfg.companyId, emptyToNull(req.query.locationId));
  const run = await prisma.manufacturingMRP.create({
    data: {
      mrpNumber: await nextNumber(prisma.manufacturingMRP, 'mrpNumber', 'MRP', req.mfg.companyId),
      runDate: new Date(),
      periodStart: new Date(),
      periodEnd: addDays(new Date(), 30),
      status: 'Calculated',
      createdBy: req.mfg.userId,
      companyId: req.mfg.companyId,
      mrpItems: {
        create: items.map((i) => ({
          materialId: i.productId,
          materialName: i.productName,
          requiredQuantity: i.required,
          availableQuantity: i.available,
          reservedQuantity: i.reserved,
          incomingQuantity: 0,
          shortageQuantity: i.shortage,
          suggestedPurchaseQuantity: i.suggestedPurchaseQty,
          suggestedProductionQuantity: 0
        }))
      }
    },
    include: { mrpItems: true }
  });
  return ok(res, {
    id: run.id,
    mrpNumber: run.mrpNumber,
    items: run.mrpItems.map((i) => ({
      productId: i.materialId,
      productName: i.materialName,
      materialName: i.materialName,
      required: i.requiredQuantity,
      requiredQty: i.requiredQuantity,
      available: i.availableQuantity,
      availableQty: i.availableQuantity,
      reserved: i.reservedQuantity,
      reservedQty: i.reservedQuantity,
      incoming: i.incomingQuantity,
      shortage: i.shortageQuantity,
      shortageQty: i.shortageQuantity,
      suggestedPurchaseQty: i.suggestedPurchaseQuantity,
      suggestedProductionQty: i.suggestedProductionQuantity
    }))
  });
});

const materialShortage = wrap(async (req, res) => {
  const items = (await explodeRequirements(req.mfg.companyId, emptyToNull(req.query.locationId))).filter(
    (i) => i.shortage > 0
  );
  return ok(res, items, {
    summary: {
      shortageCount: items.length,
      shortageQty: items.reduce((s, i) => s + Number(i.shortage || 0), 0)
    }
  });
});

const mpsExplode = wrap(async (req, res) => {
  const items = await explodeRequirements(req.mfg.companyId, emptyToNull(req.query.locationId));
  return ok(res, items);
});

const settingsGet = wrap(async (req, res) => {
  const row = await prisma.manufacturingSetting.findUnique({
    where: { companyId: req.mfg.companyId }
  });
  return ok(res, row?.settings || {
    productionOrderPrefix: 'MO-',
    workOrderPrefix: 'WO-',
    bomPrefix: 'BOM-',
    nextNumber: 1,
    allowNegativeInventory: false,
    autoCreatePurchaseOrders: false,
    sourceWarehouseId: '',
    wipWarehouseId: '',
    finishedGoodsWarehouseId: ''
  });
});

const settingsUpdate = wrap(async (req, res) => {
  const row = await prisma.manufacturingSetting.upsert({
    where: { companyId: req.mfg.companyId },
    update: { settings: req.body || {} },
    create: { companyId: req.mfg.companyId, settings: req.body || {} }
  });
  return ok(res, row.settings);
});

const productCost = wrap(async (req, res) => {
  const product = await findProduct(req.mfg.companyId, req.params.productId);
  if (!product) return fail(res, 404, 'Product not found');
  const bom = await prisma.manufacturingBOM.findFirst({
    where: { companyId: req.mfg.companyId, productId: product.id },
    include: { components: { include: { component: { select: { id: true, costPrice: true } } } } },
    orderBy: { updatedAt: 'desc' }
  });
  const routing = await prisma.manufacturingRouting.findFirst({
    where: { companyId: req.mfg.companyId, productId: product.id },
    include: { operations: { include: { workCenter: true, machine: true } } },
    orderBy: { updatedAt: 'desc' }
  });
  const materialCost = (bom?.components || []).reduce((s, c) => {
    const est = Number(c.estimatedCost || 0);
    if (est > 0) return s + est;
    return s + Number(c.component?.costPrice || 0) * Number(c.quantity || 0);
  }, 0);
  const laborCost = (routing?.operations || []).reduce(
    (s, o) => s + workflow.operationCost(o, 1).laborCost,
    0
  );
  const machineCost = (routing?.operations || []).reduce(
    (s, o) => s + workflow.operationCost(o, 1).machineCost,
    0
  );
  const settings = await workflow.companySettings(prisma, req.mfg.companyId);
  const calc = require('../services/mfgCostingCalc');
  const overhead = calc.plannedOverhead({
    labour: laborCost,
    machine: machineCost,
    labourHours: (routing?.operations || []).reduce((sum, op) => sum + workflow.operationCost(op, 1).hours, 0),
    settings
  }).amount;
  return ok(res, {
    productId: product.id,
    productName: product.name,
    materialCost,
    laborCost,
    machineCost,
    overhead,
    subcontractingCost: 0,
    totalCost: materialCost + laborCost + machineCost + overhead
  });
});

const costList = (costType) =>
  wrap(async (req, res) => {
    const rows = await prisma.manufacturingProductCost.findMany({
      where: { companyId: req.mfg.companyId, ...(costType ? { costType } : {}) },
      orderBy: { updatedAt: 'desc' }
    });
    if (rows.length) return ok(res, rows.map((r) => ({ ...r, overhead: r.overheadCost })));
    const boms = await prisma.manufacturingBOM.findMany({
      where: { companyId: req.mfg.companyId },
      include: {
        components: { include: { component: { select: { id: true, costPrice: true } } } },
        product: { select: { id: true, name: true } }
      },
      take: 50,
      orderBy: { updatedAt: 'desc' }
    });
    return ok(
      res,
      boms.map((b) => {
        const materialCost = (b.components || []).reduce((s, c) => {
          const est = Number(c.estimatedCost || 0);
          if (est > 0) return s + est;
          return s + Number(c.component?.costPrice || 0) * Number(c.quantity || 0);
        }, 0);
        return {
          productId: b.productId,
          productName: b.productName || b.product?.name,
          bomNumber: b.bomNumber,
          materialCost,
          laborCost: 0,
          machineCost: 0,
          overhead: 0,
          totalCost: materialCost || Number(b.totalEstimatedCost || 0)
        };
      })
    );
  });

const actualCost = wrap(async (req, res) => {
  const rows = await prisma.manufacturingProductCost.findMany({
    where: { companyId: req.mfg.companyId, costType: 'Actual' }
  });
  if (rows.length) return ok(res, rows.map((r) => ({ ...r, overhead: r.overheadCost })));
  const orders = await prisma.manufacturingProductionOrder.findMany({
    where: { companyId: req.mfg.companyId, status: { in: ['Completed', 'Closed', 'Partially Completed', 'Closed Short'] } },
    include: {
      bom: {
        include: {
          components: { include: { component: { select: { id: true, costPrice: true } } } }
        }
      },
      routing: { include: { operations: { include: { workCenter: true, machine: true } } } },
      workOrders: { include: { workCenter: true, machine: true } },
      materialReservations: {
        include: {
          materialIssues: true,
          component: { select: { id: true, costPrice: true } }
        }
      },
      materialIssues: { include: { component: { select: { id: true, costPrice: true } } } },
      scraps: true
    },
    orderBy: { updatedAt: 'desc' },
    take: 50
  });
  return ok(
    res,
    orders.map((o) => {
      const breakdown = workflow.orderCostBreakdown(o);
      return {
        productionOrderId: o.id,
        productionOrderNumber: o.orderNumber,
        productName: o.productName,
        status: o.status,
        materialCost: breakdown.materialCost,
        laborCost: breakdown.laborCost,
        machineCost: breakdown.machineCost,
        overhead: breakdown.overhead,
        totalCost: breakdown.totalCost,
        unitCost: breakdown.unitCost
      };
    })
  );
});

const costVariance = wrap(async (req, res) => {
  const rows = await prisma.manufacturingCostVariance.findMany({
    where: { productCost: { companyId: req.mfg.companyId } },
    include: { productCost: true }
  });
  return ok(
    res,
    rows.map((r) => ({
      productId: r.productCost.productId,
      productName: r.productCost.productName,
      standardCost: r.standardCost,
      actualCost: r.actualCost,
      variance: r.varianceAmount,
      materialVariance: r.varianceType === 'Material' ? r.varianceAmount : 0,
      laborVariance: r.varianceType === 'Labor' ? r.varianceAmount : 0,
      machineVariance: r.varianceType === 'Machine' ? r.varianceAmount : 0,
      overheadVariance: r.varianceType === 'Overhead' ? r.varianceAmount : 0
    }))
  );
});

const report = (kind) =>
  wrap(async (req, res) => {
    const { companyId } = req.mfg;
    if (kind === 'production') {
      const orders = await prisma.manufacturingProductionOrder.findMany({ where: { companyId } });
      const good = orders.reduce((s, o) => s + Number(o.producedQuantity || 0), 0);
      const planned = orders.reduce((s, o) => s + Number(o.plannedQuantity || 0), 0);
      const scrap = orders.reduce((s, o) => s + Number(o.scrapQuantity || 0), 0);
      return ok(res, {
        totalOrders: orders.length,
        goodQuantity: good,
        scrapQty: scrap,
        completionRate: planned ? Math.round((good / planned) * 100) : 0
      });
    }
    if (kind === 'material') {
      const [consumed, shortages, wip] = await Promise.all([
        prisma.manufacturingMaterialIssue.aggregate({ where: { companyId }, _sum: { issuedQuantity: true } }),
        prisma.manufacturingMaterialReservation.aggregate({ where: { companyId }, _sum: { shortageQuantity: true } }),
        prisma.manufacturingWIP.aggregate({ where: { companyId, status: 'InProgress' }, _sum: { quantity: true } })
      ]);
      return ok(res, {
        consumedQty: consumed._sum.issuedQuantity || 0,
        variance: 0,
        shortage: shortages._sum.shortageQuantity || 0,
        wipQty: wip._sum.quantity || 0
      });
    }
    if (kind === 'quality') {
      const groups = await prisma.manufacturingQualityInspection.groupBy({
        by: ['result'],
        where: { companyId },
        _count: { _all: true }
      });
      const pick = (r) => groups.find((g) => g.result === r)?._count?._all || 0;
      const total = groups.reduce((s, g) => s + g._count._all, 0);
      const failed = pick('Failed') + pick('Scrap');
      const scrapAgg = await prisma.manufacturingScrap.aggregate({ where: { companyId }, _sum: { quantity: true } });
      const reworkAgg = await prisma.manufacturingRework.aggregate({ where: { companyId }, _sum: { quantity: true } });
      return ok(res, {
        total,
        passed: pick('Passed'),
        failed,
        rework: pick('Rework'),
        scrap: pick('Scrap'),
        scrapQty: scrapAgg._sum.quantity || 0,
        reworkQty: reworkAgg._sum.quantity || 0,
        rejectionRate: total ? Math.round((failed / total) * 100) : 0
      });
    }
    if (kind === 'machine') {
      const machines = await prisma.manufacturingMachine.findMany({ where: { companyId } });
      const maint = await prisma.manufacturingMaintenanceOrder.aggregate({
        where: { companyId },
        _sum: { cost: true, downtime: true }
      });
      return ok(res, {
        total: machines.length,
        running: machines.filter((m) => m.currentStatus === 'Running').length,
        downtime: Number(((maint._sum.downtime || 0) / 60).toFixed(1)),
        maintenanceCost: maint._sum.cost || 0
      });
    }
    if (kind === 'efficiency') {
      const orders = await prisma.manufacturingProductionOrder.findMany({ where: { companyId } });
      const planned = orders.reduce((s, o) => s + Number(o.plannedQuantity || 0), 0);
      const actual = orders.reduce((s, o) => s + Number(o.producedQuantity || 0), 0);
      const pct = planned ? Math.round((actual / planned) * 100) : 0;
      return ok(res, { efficiency: pct, yield: pct, capacityUtilization: pct, oee: pct });
    }
    const standard = await prisma.manufacturingProductCost.aggregate({
      where: { companyId, costType: 'Standard' },
      _sum: { totalCost: true, laborCost: true }
    });
    const actualC = await prisma.manufacturingProductCost.aggregate({
      where: { companyId, costType: 'Actual' },
      _sum: { totalCost: true }
    });
    return ok(res, {
      standardCost: standard._sum.totalCost || 0,
      actualCost: actualC._sum.totalCost || 0,
      variance: Number(actualC._sum.totalCost || 0) - Number(standard._sum.totalCost || 0),
      laborCost: standard._sum.laborCost || 0
    });
  });

const emptyList = wrap(async (_req, res) => {
  return ok(res, [], { pagination: paginationMeta(1, 20, 0) });
});

const listOperations = wrap(async (req, res) => {
  const { page, limit, skip } = paginationParams(req);
  const where = {
    routing: { companyId: req.mfg.companyId },
    ...searchOr(['operationName'], req.query.search)
  };
  const [data, total] = await Promise.all([
    prisma.manufacturingRoutingOperation.findMany({
      where,
      include: { workCenter: true, routing: { select: { routingNumber: true, productName: true } } },
      skip,
      take: limit,
      orderBy: { sequence: 'asc' }
    }),
    prisma.manufacturingRoutingOperation.count({ where })
  ]);
  return ok(
    res,
    data.map((op) => ({
      id: op.id,
      name: op.operationName,
      operationName: op.operationName,
      code: op.routing?.routingNumber,
      workCenterName: op.workCenter?.name,
      setupTime: op.setupTime,
      runTime: op.runTime,
      cost: op.estimatedCost
    })),
    { pagination: paginationMeta(page, limit, total) }
  );
});

const listTracking = wrap(async (req, res) => {
  const { page, limit, skip } = paginationParams(req);
  const where = { companyId: req.mfg.companyId };
  const [data, total] = await Promise.all([
    prisma.manufacturingProductionOrder.findMany({
      where,
      skip,
      take: limit,
      orderBy: { updatedAt: 'desc' }
    }),
    prisma.manufacturingProductionOrder.count({ where })
  ]);
  return ok(
    res,
    data.map((o) => ({
      ...serializeRow('production-orders', o),
      productionOrderNumber: o.orderNumber,
      planned: o.plannedQuantity,
      goodQuantity: o.producedQuantity,
      scrapQuantity: o.scrapQuantity
    })),
    { pagination: paginationMeta(page, limit, total) }
  );
});

const filteredRequests = (type) =>
  wrap(async (req, res) => {
    const { page, limit, skip } = paginationParams(req);
    const where = { companyId: req.mfg.companyId, requestType: type };
    const [data, total] = await Promise.all([
      prisma.manufacturingMaintenanceRequest.findMany({
        where,
        include: { machine: true },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' }
      }),
      prisma.manufacturingMaintenanceRequest.count({ where })
    ]);
    return ok(res, data.map((r) => serializeRow('maintenance-requests', r)), {
      pagination: paginationMeta(page, limit, total)
    });
  });

const recordConversionCost = wrap(async (req, res) => {
  const { companyId, userId } = req.mfg;
  const amount = Number(req.body?.amount);
  const reference = req.body?.sourceReference;
  const postingDate = new Date(req.body?.postingDate || Date.now());
  if (!Number.isFinite(amount) || amount <= 0 || typeof reference !== 'string' || !reference.trim() ||
      !Number.isFinite(+postingDate)) {
    return fail(res, 400, 'Provide a positive conversion cost, a posting date and its approved source reference.');
  }
  const posting = await prisma.$transaction(async (tx) => {
    const { getFifoCutover, postConversion } = require('../warehouse/services/fifoPostingService');
    await getFifoCutover(tx, companyId, { lock: true });
    const order = await tx.manufacturingProductionOrder.findFirst({
      where: { id: req.params.id, companyId },
      select: { orderNumber: true, status: true },
    });
    if (!order || ['Draft', 'Completed', 'Closed', 'Cancelled'].includes(order.status)) {
      throw Object.assign(new Error('Conversion costs require an active, unfinished production order.'), { statusCode: 409 });
    }
    return postConversion(tx, {
      companyId, userId, postingDate, amount, sourceReference: reference.trim(),
      productionKey: order.orderNumber, postingKey: `conversion:${req.params.id}:${reference.trim()}`,
    });
  });
  return ok(res, { id: posting.id, amount: posting.result.amount });
});

module.exports = {
  recordConversionCost,
  wrap,
  listResource,
  getResource,
  createResource,
  updateResource,
  removeResource,
  getProductionOrder,
  releaseOrder,
  startOrder,
  pauseOrder,
  resumeOrder,
  completeOrder,
  closeOrder,
  closeShortOrder,
  cancelOrder,
  orderMaterials,
  orderOperations,
  orderCosting,
  orderHistory,
  issueMaterials,
  recordMaterialUsage,
  completionReport,
  recordScrap,
  recordByproducts,
  recordOutput,
  productDefaults,
  jobCardDefaults,
  explodeBom,
  productionCapacityOverview,
  productionCapacityCalculate,
  workOrderAction,
  dashboard,
  runMrp,
  materialShortage,
  mpsExplode,
  settingsGet,
  settingsUpdate,
  productCost,
  costList,
  actualCost,
  costVariance,
  report,
  emptyList,
  listOperations,
  listTracking,
  filteredRequests,
  RESOURCES
};
