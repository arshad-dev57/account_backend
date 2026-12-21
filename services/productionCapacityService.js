'use strict';

/**
 * Production capacity from BOM + live stock.
 * Material capacity is bottleneck of (usable stock / qty per finished unit).
 * Time capacity uses routing run-time vs workstation hours when a routing exists.
 */

const workflow = require('../utils/manufacturingWorkflow');

function toNum(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function round4(value) {
  return Math.round((Number(value) || 0) * 10000) / 10000;
}

function floorQty(value) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value * 10000) / 10000;
}

function workingHoursOf(workCenter) {
  const hours = workCenter?.workingHours;
  if (hours && typeof hours === 'object' && hours.start && hours.end) {
    const [sh, sm] = String(hours.start).split(':').map(Number);
    const [eh, em] = String(hours.end).split(':').map(Number);
    const mins = eh * 60 + (em || 0) - (sh * 60 + (sm || 0));
    if (mins > 0) return mins / 60;
  }
  return 8;
}

function parseJsonList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseOptions(input = {}) {
  const stockMode = String(input.stockMode || 'available').toLowerCase();
  return {
    locationId: input.locationId ? String(input.locationId) : null,
    stockMode: stockMode === 'current' ? 'current' : 'available',
    includeIncoming: input.includeIncoming === true || input.includeIncoming === '1' || input.includeIncoming === 'true',
    reserveOpenWorkOrders:
      input.reserveOpenWorkOrders === true ||
      input.reserveOpenWorkOrders === '1' ||
      input.reserveOpenWorkOrders === 'true',
    safetyPercent: Math.max(0, Math.min(90, toNum(input.safetyPercent, 0))),
    applyScrap: input.applyScrap !== false && input.applyScrap !== '0' && input.applyScrap !== 'false',
    applyProcessLoss:
      input.applyProcessLoss !== false && input.applyProcessLoss !== '0' && input.applyProcessLoss !== 'false',
    explodeSubAssemblies:
      input.explodeSubAssemblies === true ||
      input.explodeSubAssemblies === '1' ||
      input.explodeSubAssemblies === 'true',
    horizonDays: Math.max(1, Math.min(365, toNum(input.horizonDays, 1))),
    extraStock: parseJsonList(input.extraStock),
    lines: parseJsonList(input.lines),
    bomId: input.bomId ? String(input.bomId) : null,
    productId: input.productId ? String(input.productId) : null,
    quantity: input.quantity != null && input.quantity !== '' ? toNum(input.quantity, 0) : null
  };
}

async function loadStock(prisma, companyId, locationId) {
  const where = { companyId };
  if (locationId) where.locationId = locationId;
  const rows = await prisma.productStock.findMany({ where });
  const map = new Map();
  for (const row of rows) {
    const prev = map.get(row.productId) || {
      available: 0,
      reserved: 0,
      current: 0,
      minimum: 0
    };
    prev.available += toNum(row.availableStock);
    prev.reserved += toNum(row.reservedStock);
    prev.current += toNum(row.currentStock);
    prev.minimum += toNum(row.minimumStock);
    map.set(row.productId, prev);
  }
  return map;
}

async function loadIncoming(prisma, companyId) {
  const incoming = new Map();
  if (!prisma.purchaseOrder) return incoming;
  const orders = await prisma.purchaseOrder.findMany({
    where: {
      companyId,
      isDeleted: false,
      status: { notIn: ['Draft', 'Cancelled'] }
    },
    include: {
      items: {
        include: {
          goodsReceivingItems: {
            select: { receivingQuantity: true }
          }
        }
      }
    }
  });
  for (const order of orders) {
    for (const item of order.items || []) {
      const received = (item.goodsReceivingItems || []).reduce(
        (sum, line) => sum + toNum(line.receivingQuantity),
        0
      );
      const remaining = Math.max(0, toNum(item.quantity) - received);
      if (remaining <= 0) continue;
      incoming.set(item.productId, (incoming.get(item.productId) || 0) + remaining);
    }
  }
  return incoming;
}

function pickDefaultBom(boms, productId) {
  const forProduct = boms.filter((b) => b.productId === productId);
  return (
    forProduct.find((b) => b.isDefault && b.status === 'Active') ||
    forProduct.find((b) => b.status === 'Active') ||
    forProduct[0] ||
    null
  );
}

function perUnitComponents(bom, options) {
  const bomQty = Math.max(toNum(bom.quantity, 1), 0.000001);
  // Process loss is finished-output yield. It scales material need and is not component damage.
  const loss = options.applyProcessLoss ? 1 + toNum(bom.processLossPercentage) / 100 : 1;
  return (bom.components || []).map((comp) => {
    const per = workflow.componentPerUnit(comp, bomQty, {
      applyDamage: Boolean(options.applyScrap),
      processLossMultiplier: loss
    });
    return {
      productId: comp.componentId,
      productName: comp.componentName,
      unit: comp.unitOfMeasure || '',
      qtyPerUnit: per.totalPerUnit,
      normalPerUnit: per.normalPerUnit,
      damagePerUnit: per.damagePerUnit,
      scrapPercentage: toNum(comp.scrapPercentage),
      expectedDamageMode: per.mode,
      expectedDamageQty: toNum(comp.expectedDamageQty),
      bomNo: comp.bomNo || null,
      doNotExplode: Boolean(comp.doNotExplode)
    };
  });
}

function usableQty(stockRow, incomingQty, extraQty, options) {
  const base =
    options.stockMode === 'current' ? toNum(stockRow?.current) : toNum(stockRow?.available);
  const incoming = options.includeIncoming ? toNum(incomingQty) : 0;
  const extra = toNum(extraQty);
  const safety = options.safetyPercent / 100;
  const raw = Math.max(0, base + incoming + extra);
  return raw * (1 - safety);
}

function mergeNeed(map, productId, name, unit, qty, normalQty, damageQty) {
  const prev = map.get(productId) || {
    productId,
    productName: name,
    unit,
    qtyPerUnit: 0,
    normalPerUnit: 0,
    damagePerUnit: 0
  };
  prev.qtyPerUnit += qty;
  prev.normalPerUnit += normalQty != null ? normalQty : qty;
  prev.damagePerUnit += damageQty != null ? damageQty : 0;
  if (!prev.productName && name) prev.productName = name;
  if (!prev.unit && unit) prev.unit = unit;
  map.set(productId, prev);
}

function explodeBomNeeds(bom, qty, options, bomById, bomByProduct, depth, visiting) {
  const needs = new Map();
  if (!bom || qty <= 0 || depth > 8 || visiting.has(bom.id)) return needs;
  visiting.add(bom.id);
  const lines = perUnitComponents(bom, options);

  for (const line of lines) {
    const required = line.qtyPerUnit * qty;
    const childBom =
      !line.doNotExplode && options.explodeSubAssemblies
        ? bomById.get(line.bomNo) || pickDefaultBom([...bomByProduct.values()].flat(), line.productId)
        : null;

    if (childBom && childBom.id !== bom.id) {
      const childNeeds = explodeBomNeeds(
        childBom,
        required,
        options,
        bomById,
        bomByProduct,
        depth + 1,
        visiting
      );
      for (const child of childNeeds.values()) {
        mergeNeed(
          needs,
          child.productId,
          child.productName,
          child.unit,
          child.qtyPerUnit,
          child.normalPerUnit,
          child.damagePerUnit
        );
      }
    } else {
      mergeNeed(
        needs,
        line.productId,
        line.productName,
        line.unit,
        required,
        line.normalPerUnit * qty,
        line.damagePerUnit * qty
      );
    }
  }
  visiting.delete(bom.id);
  return needs;
}

function cloneStock(stockMap) {
  const next = new Map();
  for (const [id, row] of stockMap.entries()) next.set(id, { ...row });
  return next;
}

function extraMapOf(extraStock) {
  const map = new Map();
  for (const row of extraStock || []) {
    if (!row?.productId) continue;
    map.set(String(row.productId), (map.get(String(row.productId)) || 0) + toNum(row.qty ?? row.quantity));
  }
  return map;
}

function bakeSupplyIntoStock(stockMap, incomingMap, extraMap, options) {
  const pool = cloneStock(stockMap);
  const ids = new Set([...pool.keys(), ...incomingMap.keys(), ...extraMap.keys()]);
  const keep = 1 - options.safetyPercent / 100;
  for (const id of ids) {
    const row = pool.get(id) || { available: 0, reserved: 0, current: 0, minimum: 0 };
    const add =
      (options.includeIncoming ? toNum(incomingMap.get(id)) : 0) + toNum(extraMap.get(id));
    if (options.stockMode === 'current') {
      row.current = Math.max(0, row.current + add) * keep;
    } else {
      row.available = Math.max(0, row.available + add) * keep;
    }
    pool.set(id, row);
  }
  return pool;
}

function materialRows(needs, stockMap, incomingMap, extraMap, options, plannedQty) {
  const rows = [];
  let maxUnits = Number.POSITIVE_INFINITY;
  let bottleneck = null;
  for (const need of needs.values()) {
    const stock = stockMap.get(need.productId) || {
      available: 0,
      reserved: 0,
      current: 0,
      minimum: 0
    };
    const incoming = incomingMap.get(need.productId) || 0;
    const extra = extraMap.get(need.productId) || 0;
    const usable = usableQty(stock, incoming, extra, options);
    const perUnit = need.qtyPerUnit;
    const normalPerUnit = need.normalPerUnit != null ? need.normalPerUnit : perUnit;
    const damagePerUnit = need.damagePerUnit != null ? need.damagePerUnit : 0;
    const possible = perUnit > 0 ? usable / perUnit : Number.POSITIVE_INFINITY;
    if (possible < maxUnits) {
      maxUnits = possible;
      bottleneck = need;
    }
    const required = plannedQty != null ? perUnit * plannedQty : perUnit;
    const normalRequired = plannedQty != null ? normalPerUnit * plannedQty : normalPerUnit;
    const damageRequired = plannedQty != null ? damagePerUnit * plannedQty : damagePerUnit;
    const shortage = plannedQty != null ? Math.max(0, required - usable) : 0;
    const leftover = plannedQty != null ? usable - required : usable;
    rows.push({
      productId: need.productId,
      productName: need.productName,
      unit: need.unit,
      qtyPerUnit: round4(perUnit),
      normalPerUnit: round4(normalPerUnit),
      damagePerUnit: round4(damagePerUnit),
      onHand: round4(options.stockMode === 'current' ? stock.current : stock.available),
      reserved: round4(stock.reserved),
      incoming: round4(incoming),
      extra: round4(extra),
      usable: round4(usable),
      possibleUnits: round4(possible === Number.POSITIVE_INFINITY ? 0 : possible),
      required: round4(required),
      normalRequired: round4(normalRequired),
      expectedDamage: round4(damageRequired),
      shortage: round4(shortage),
      leftover: round4(Math.max(0, leftover)),
      isBottleneck: false
    });
  }
  if (!Number.isFinite(maxUnits)) maxUnits = 0;
  const capacity = floorQty(maxUnits);
  if (bottleneck) {
    const hit = rows.find((r) => r.productId === bottleneck.productId);
    if (hit) hit.isBottleneck = true;
  }
  rows.sort((a, b) => a.possibleUnits - b.possibleUnits);
  return { rows, capacity, bottleneck };
}

function routingTimeCapacity(bom, routingById, workCenters, horizonDays) {
  const routing = bom.routingId ? routingById.get(bom.routingId) : null;
  const ops = routing?.operations || [];
  if (!ops.length) {
    return { hasRouting: false, dailyUnits: null, horizonUnits: null, bottleneckWorkstation: null, operations: [] };
  }
  const operations = [];
  let dailyUnits = Number.POSITIVE_INFINITY;
  let bottleneckWorkstation = null;
  for (const op of ops) {
    const wc = workCenters.get(op.workCenterId);
    const hours = workingHoursOf(wc);
    const efficiency = Math.max(1, toNum(wc?.efficiency, 100)) / 100;
    const capacityPerHour = toNum(wc?.capacity, 0);
    const runMins = toNum(op.runTime);
    const setupMins = toNum(op.setupTime);
    let unitsFromTime = Number.POSITIVE_INFINITY;
    if (runMins > 0) {
      unitsFromTime = ((hours * 60 * efficiency) - setupMins) / runMins;
    } else if (capacityPerHour > 0) {
      unitsFromTime = hours * capacityPerHour * efficiency;
    }
    if (unitsFromTime < dailyUnits) {
      dailyUnits = unitsFromTime;
      bottleneckWorkstation = wc?.name || op.operationName;
    }
    operations.push({
      operationName: op.operationName,
      workstation: wc?.name || op.workCenterId,
      runTimeMins: runMins,
      setupTimeMins: setupMins,
      hoursPerDay: round4(hours),
      efficiency: toNum(wc?.efficiency, 100),
      dailyUnits: round4(Number.isFinite(unitsFromTime) ? Math.max(0, unitsFromTime) : 0)
    });
  }
  if (!Number.isFinite(dailyUnits)) dailyUnits = 0;
  dailyUnits = Math.max(0, dailyUnits);
  return {
    hasRouting: true,
    dailyUnits: floorQty(dailyUnits),
    horizonUnits: floorQty(dailyUnits * horizonDays),
    bottleneckWorkstation,
    operations
  };
}

function subtractOpenWorkOrders(stockMap, orders, bomById, bomByProduct, options) {
  if (!options.reserveOpenWorkOrders) return stockMap;
  const pool = cloneStock(stockMap);
  for (const order of orders) {
    const remaining = Math.max(0, toNum(order.remainingQuantity, toNum(order.plannedQuantity) - toNum(order.producedQuantity)));
    if (remaining <= 0) continue;
    const bom =
      (order.bomId && bomById.get(order.bomId)) ||
      pickDefaultBom([...bomByProduct.values()].flat(), order.productId);
    if (!bom) continue;
    for (const line of perUnitComponents(bom, options)) {
      const need = line.qtyPerUnit * remaining;
      const row = pool.get(line.productId) || { available: 0, reserved: 0, current: 0, minimum: 0 };
      if (options.stockMode === 'current') row.current = Math.max(0, row.current - need);
      else row.available = Math.max(0, row.available - need);
      pool.set(line.productId, row);
    }
  }
  return pool;
}

async function loadContext(prisma, companyId, options) {
  const [boms, stockMap, incomingMap, locations, workCenters, routings, openOrders, products] =
    await Promise.all([
      prisma.manufacturingBOM.findMany({
        where: { companyId, status: { not: 'Obsolete' } },
        include: { components: { orderBy: { sequence: 'asc' } } },
        orderBy: [{ productName: 'asc' }, { version: 'desc' }]
      }),
      loadStock(prisma, companyId, options.locationId),
      options.includeIncoming ? loadIncoming(prisma, companyId) : Promise.resolve(new Map()),
      prisma.location.findMany({
        where: { companyId, isDeleted: false, isActive: true },
        select: { id: true, name: true, code: true, isDefault: true },
        orderBy: { name: 'asc' }
      }),
      prisma.manufacturingWorkCenter.findMany({
        where: { companyId }
      }),
      prisma.manufacturingRouting.findMany({
        where: { companyId, status: { not: 'Obsolete' } },
        include: { operations: { orderBy: { sequence: 'asc' } } }
      }),
      prisma.manufacturingProductionOrder.findMany({
        where: {
          companyId,
          status: { in: ['Planned', 'Released', 'InProgress', 'Paused'] }
        },
        select: {
          id: true,
          orderNumber: true,
          productId: true,
          bomId: true,
          plannedQuantity: true,
          producedQuantity: true,
          remainingQuantity: true,
          status: true
        }
      }),
      prisma.product.findMany({
        where: { companyId },
        select: { id: true, name: true, sku: true, stockUnitName: true }
      })
    ]);

  const productById = new Map(products.map((p) => [p.id, p]));
  const bomById = new Map(boms.map((b) => [b.id, b]));
  const bomByProduct = new Map();
  for (const bom of boms) {
    if (!bomByProduct.has(bom.productId)) bomByProduct.set(bom.productId, []);
    bomByProduct.get(bom.productId).push(bom);
  }
  const routingById = new Map(routings.map((r) => [r.id, r]));
  const workCenterById = new Map(workCenters.map((w) => [w.id, w]));
  const extraMap = extraMapOf(options.extraStock);
  const committedStock = subtractOpenWorkOrders(
    stockMap,
    openOrders,
    bomById,
    bomByProduct,
    options
  );

  return {
    boms,
    stockMap: committedStock,
    rawStockMap: stockMap,
    incomingMap,
    locations,
    routingById,
    workCenterById,
    openOrders,
    productById,
    bomById,
    bomByProduct,
    extraMap
  };
}

function evaluateBom(bom, ctx, options, plannedQty) {
  const needsMap = options.explodeSubAssemblies
    ? explodeBomNeeds(bom, 1, options, ctx.bomById, ctx.bomByProduct, 0, new Set())
    : new Map(
        perUnitComponents(bom, options).map((line) => [
          line.productId,
          {
            productId: line.productId,
            productName: line.productName || ctx.productById.get(line.productId)?.name || '',
            unit: line.unit,
            qtyPerUnit: line.qtyPerUnit,
            normalPerUnit: line.normalPerUnit,
            damagePerUnit: line.damagePerUnit
          }
        ])
      );

  const material = materialRows(
    needsMap,
    ctx.stockMap,
    ctx.incomingMap,
    ctx.extraMap,
    options,
    plannedQty
  );
  const time = routingTimeCapacity(bom, ctx.routingById, ctx.workCenterById, options.horizonDays);
  const timeCap = time.hasRouting ? time.horizonUnits : null;
  const combined =
    timeCap == null ? material.capacity : Math.min(material.capacity, timeCap);
  const product = ctx.productById.get(bom.productId);
  const canMakePlan =
    plannedQty == null ? material.capacity > 0 : material.rows.every((r) => r.shortage <= 0);
  const shortages = material.rows.filter((r) => r.shortage > 0);

  return {
    bomId: bom.id,
    bomNumber: bom.bomNumber,
    version: bom.version,
    status: bom.status,
    isDefault: bom.isDefault,
    productId: bom.productId,
    productName: bom.productName || product?.name || '',
    sku: product?.sku || '',
    uom: bom.uom || product?.stockUnitName || 'Nos',
    bomQuantity: toNum(bom.quantity, 1),
    processLossPercentage: toNum(bom.processLossPercentage),
    materialCapacity: material.capacity,
    timeCapacity: timeCap,
    combinedCapacity: floorQty(combined),
    plannedQty: plannedQty,
    canMakePlan,
    bottleneck: material.bottleneck
      ? {
          productId: material.bottleneck.productId,
          productName: material.bottleneck.productName,
          unit: material.bottleneck.unit
        }
      : null,
    materials: material.rows,
    shortages,
    buyList: shortages.map((row) => ({
      productId: row.productId,
      productName: row.productName,
      unit: row.unit,
      shortQty: row.shortage
    })),
    time
  };
}

function evaluateMix(lines, ctx, options) {
  const remaining = bakeSupplyIntoStock(ctx.stockMap, ctx.incomingMap, ctx.extraMap, options);
  const mixCtx = {
    ...ctx,
    stockMap: remaining,
    incomingMap: new Map(),
    extraMap: new Map()
  };
  const mixOptions = { ...options, includeIncoming: false, safetyPercent: 0 };
  const results = [];
  const totals = new Map();

  for (const line of lines) {
    const bom =
      (line.bomId && ctx.bomById.get(String(line.bomId))) ||
      pickDefaultBom(ctx.boms, String(line.productId || ''));
    if (!bom) {
      results.push({
        productId: line.productId || null,
        bomId: line.bomId || null,
        quantity: toNum(line.quantity, 0),
        error: 'No BOM found for this item'
      });
      continue;
    }
    const qty = Math.max(0, toNum(line.quantity, 0));
    const snapshotCtx = { ...mixCtx, stockMap: remaining };
    const evaluated = evaluateBom(bom, snapshotCtx, mixOptions, qty);
    for (const mat of evaluated.materials) {
      const need = mat.qtyPerUnit * qty;
      const row = remaining.get(mat.productId) || {
        available: 0,
        reserved: 0,
        current: 0,
        minimum: 0
      };
      if (options.stockMode === 'current') row.current = Math.max(0, row.current - need);
      else row.available = Math.max(0, row.available - need);
      remaining.set(mat.productId, row);

      const prev = totals.get(mat.productId) || {
        productId: mat.productId,
        productName: mat.productName,
        unit: mat.unit,
        required: 0,
        normalRequired: 0,
        expectedDamage: 0,
        usable: mat.usable
      };
      prev.required += need;
      prev.normalRequired += (mat.normalPerUnit || 0) * qty;
      prev.expectedDamage += (mat.damagePerUnit || 0) * qty;
      totals.set(mat.productId, prev);
    }
    results.push(evaluated);
  }

  const materialTotals = [...totals.values()].map((row) => ({
    ...row,
    required: round4(row.required),
    normalRequired: round4(row.normalRequired),
    expectedDamage: round4(row.expectedDamage),
    usable: round4(row.usable),
    shortage: round4(Math.max(0, row.required - row.usable)),
    leftover: round4(Math.max(0, row.usable - row.required))
  }));
  const feasible = materialTotals.every((row) => row.shortage <= 0) && results.every((r) => !r.error);

  return { feasible, lines: results, materialTotals };
}

async function overview(prisma, companyId, rawOptions) {
  const options = parseOptions(rawOptions);
  const ctx = await loadContext(prisma, companyId, options);
  const active = ctx.boms.filter((b) => b.status === 'Active' || b.isDefault);
  const unique = [];
  const seen = new Set();
  for (const productId of [...new Set(active.map((b) => b.productId))]) {
    const bom = pickDefaultBom(ctx.boms, productId);
    if (bom && !seen.has(bom.id)) {
      seen.add(bom.id);
      unique.push(bom);
    }
  }

  const items = unique.map((bom) => {
    const evaluated = evaluateBom(bom, ctx, options, null);
    return {
      bomId: evaluated.bomId,
      bomNumber: evaluated.bomNumber,
      productId: evaluated.productId,
      productName: evaluated.productName,
      sku: evaluated.sku,
      uom: evaluated.uom,
      materialCapacity: evaluated.materialCapacity,
      timeCapacity: evaluated.timeCapacity,
      combinedCapacity: evaluated.combinedCapacity,
      bottleneck: evaluated.bottleneck,
      componentCount: evaluated.materials.length
    };
  });

  const materialCatalog = [];
  const seenMat = new Set();
  for (const bom of ctx.boms) {
    for (const comp of bom.components || []) {
      if (!comp.componentId || seenMat.has(comp.componentId)) continue;
      seenMat.add(comp.componentId);
      materialCatalog.push({
        id: comp.componentId,
        name: comp.componentName,
        unit: comp.unitOfMeasure || ctx.productById.get(comp.componentId)?.stockUnitName || ''
      });
    }
  }

  return {
    options,
    locations: ctx.locations,
    boms: ctx.boms.map((b) => ({
      id: b.id,
      bomNumber: b.bomNumber,
      productId: b.productId,
      productName: b.productName,
      version: b.version,
      status: b.status,
      isDefault: b.isDefault
    })),
    materials: materialCatalog,
    openWorkOrders: ctx.openOrders.length,
    items
  };
}

async function calculate(prisma, companyId, rawOptions) {
  const options = parseOptions(rawOptions);
  const ctx = await loadContext(prisma, companyId, options);

  if (options.lines.length) {
    return {
      options,
      mix: evaluateMix(options.lines, ctx, options)
    };
  }

  const bom =
    (options.bomId && ctx.bomById.get(options.bomId)) ||
    (options.productId && pickDefaultBom(ctx.boms, options.productId));
  if (!bom) {
    const err = new Error('Select a BOM or finished item that has a BOM');
    err.status = 400;
    throw err;
  }

  const plannedQty = options.quantity && options.quantity > 0 ? options.quantity : null;
  return {
    options,
    result: evaluateBom(bom, ctx, options, plannedQty)
  };
}

module.exports = {
  parseOptions,
  overview,
  calculate,
  perUnitComponents,
  materialRows
};
