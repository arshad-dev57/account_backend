/**
 * Multi-location inventory helpers.
 * Product.currentStock = sum of ProductStock across all locations (kept in sync).
 */

const prisma = require('../../prisma/client');

async function resolveAllowNegative(tx, companyId, allowNegative) {
  if (allowNegative) return true;
  if (!companyId) return false;
  try {
    const row = await tx.companyInventorySetting.findUnique({
      where: { companyId },
      select: { allowNegativeStock: true },
    });
    return Boolean(row?.allowNegativeStock);
  } catch {
    return false;
  }
}

function availableFromStock(current, reserved) {
  const qty = Number(current) || 0;
  const held = Number(reserved) || 0;
  if (qty < 0) return qty - held;
  return Math.max(0, qty - held);
}

async function ensureDefaultLocation(txOrPrisma, companyId, userId) {
  const db = txOrPrisma || prisma;
  const existing = await db.location.findFirst({
    where: { companyId, isDeleted: false, isDefault: true },
  });
  if (existing) return existing;

  const any = await db.location.findFirst({
    where: { companyId, isDeleted: false },
    orderBy: { createdAt: 'asc' },
  });
  if (any) {
    return db.location.update({
      where: { id: any.id },
      data: { isDefault: true },
    });
  }

  return db.location.create({
    data: {
      companyId,
      name: 'Main Warehouse',
      code: 'MAIN',
      type: 'Warehouse',
      isDefault: true,
      isActive: true,
      createdBy: userId || null,
    },
  });
}

async function resolveLocationId(txOrPrisma, companyId, locationId, userId, opts = {}) {
  const db = txOrPrisma || prisma;
  const { assertCanUseLocationId, getLocationScope } = require('../../utils/locationAccessHelper');
  const required = opts.required === true;
  const allowCreateDefault = opts.allowCreateDefault === true;

  if (locationId) {
    const loc = await db.location.findFirst({
      where: { id: locationId, companyId, isDeleted: false, isActive: true },
    });
    if (!loc) {
      const err = new Error('Location not found or inactive for this company');
      err.statusCode = 400;
      throw err;
    }
    assertCanUseLocationId(loc.id);
    return loc.id;
  }

  // Prefer existing default / first location — never auto-create unless explicitly allowed
  let def = await db.location.findFirst({
    where: { companyId, isDeleted: false, isDefault: true, isActive: true },
  });
  if (!def) {
    def = await db.location.findFirst({
      where: { companyId, isDeleted: false, isActive: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  if (!def && allowCreateDefault) {
    def = await ensureDefaultLocation(db, companyId, userId);
  }

  if (!def) {
    if (required) {
      const err = new Error(
        'No warehouse/location configured. Create a warehouse before performing inventory operations.'
      );
      err.statusCode = 400;
      err.code = 'WAREHOUSE_REQUIRED';
      throw err;
    }
    return null;
  }

  const scope = getLocationScope();
  if (scope && !scope.isAdmin && Array.isArray(scope.ids) && scope.ids.length) {
    if (scope.ids.includes(def.id)) return def.id;
    return scope.ids[0];
  }
  if (scope && !scope.isAdmin) {
    const err = new Error('No location assigned to this user');
    err.statusCode = 403;
    throw err;
  }
  return def.id;
}

/** Inventory/stock writes: location required; never auto-creates. */
async function resolveLocationIdRequired(txOrPrisma, companyId, locationId, userId) {
  return resolveLocationId(txOrPrisma, companyId, locationId, userId, {
    required: true,
    allowCreateDefault: false,
  });
}

async function getOrCreateProductStock(tx, { companyId, productId, locationId }) {
  let row = await tx.productStock.findUnique({
    where: {
      productId_locationId: { productId, locationId },
    },
  });
  if (row) return row;

  return tx.productStock.create({
    data: {
      companyId,
      productId,
      locationId,
      currentStock: 0,
      reservedStock: 0,
      availableStock: 0,
    },
  });
}

/**
 * If Product.currentStock is higher than the sum of location rows
 * (legacy data / poisoned 0-row), move the leftover onto this location.
 */
async function absorbUnallocatedStock(tx, { productId, locationId }) {
  const product = await tx.product.findUnique({
    where: { id: productId },
    select: { currentStock: true, reservedStock: true },
  });
  if (!product) return 0;

  const agg = await tx.productStock.aggregate({
    where: { productId },
    _sum: { currentStock: true, reservedStock: true },
  });
  const allocated = agg._sum.currentStock || 0;
  const unallocated = (product.currentStock || 0) - allocated;
  if (unallocated <= 0) return 0;

  const row = await tx.productStock.findUnique({
    where: { productId_locationId: { productId, locationId } },
  });
  if (!row) return 0;

  const reservedUnallocated = Math.max(
    0,
    (product.reservedStock || 0) - (agg._sum.reservedStock || 0)
  );
  const newCurrent = row.currentStock + unallocated;
  const newReserved = (row.reservedStock || 0) + reservedUnallocated;
  await tx.productStock.update({
    where: { id: row.id },
    data: {
      currentStock: newCurrent,
      reservedStock: newReserved,
      availableStock: availableFromStock(newCurrent, newReserved),
    },
  });
  return unallocated;
}

async function syncProductTotalStock(tx, productId) {
  const agg = await tx.productStock.aggregate({
    where: { productId },
    _sum: { currentStock: true, reservedStock: true },
  });
  const current = agg._sum.currentStock || 0;
  const reserved = agg._sum.reservedStock || 0;
  const available = availableFromStock(current, reserved);

  const product = await tx.product.findUnique({
    where: { id: productId },
    select: { costPrice: true, averageCost: true },
  });

  // Stock value = on-hand × inventory cost (averageCost preferred; never selling price)
  const unitCost =
    product?.averageCost != null && product.averageCost > 0
      ? product.averageCost
      : product?.costPrice || 0;

  return tx.product.update({
    where: { id: productId },
    data: {
      currentStock: current,
      reservedStock: reserved,
      availableStock: available,
      totalValue: current * unitCost,
    },
  });
}

async function getLocationAvailability(tx, { productId, locationId }) {
  // No warehouse selected — fall back to company-wide product stock
  if (!locationId) {
    const product = await tx.product.findUnique({
      where: { id: productId },
      select: { currentStock: true, reservedStock: true },
    });
    const current = product?.currentStock || 0;
    const reserved = product?.reservedStock || 0;
    return {
      current,
      reserved,
      available: availableFromStock(current, reserved),
    };
  }

  const stock = await tx.productStock.findUnique({
    where: { productId_locationId: { productId, locationId } },
  });
  const current = stock?.currentStock || 0;
  const reserved = stock?.reservedStock || 0;
  return {
    current,
    reserved,
    available: availableFromStock(current, reserved),
  };
}

/**
 * Company-wide stock adjust when POS terminal has no warehouse.
 * Draws from / returns to any ProductStock rows; falls back to Product.currentStock
 * when no location rows exist. Never auto-creates a warehouse.
 */
async function adjustUnscopedStock(
  tx,
  {
    companyId,
    productId,
    delta,
    checkAvailable = false,
    productName,
    allowNegative = false,
  }
) {
  allowNegative = await resolveAllowNegative(tx, companyId, allowNegative);
  const qtyDelta = Number(delta) || 0;
  const product = await tx.product.findFirst({
    where: { id: productId, companyId },
    select: {
      id: true,
      name: true,
      currentStock: true,
      reservedStock: true,
      availableStock: true,
    },
  });
  if (!product) {
    const err = new Error(`Product not found: ${productName || productId}`);
    err.statusCode = 404;
    throw err;
  }

  const previousCompanyStock = product.currentStock || 0;
  const label = productName ? ` for ${productName}` : '';

  if (qtyDelta < 0) {
    const need = Math.abs(qtyDelta);
    const available =
      product.availableStock != null
        ? product.availableStock
        : availableFromStock(previousCompanyStock, product.reservedStock || 0);

    if (checkAvailable && need > available && !allowNegative) {
      const err = new Error(
        `Insufficient available stock${label}. Available: ${available}, Required: ${need}`
      );
      err.statusCode = 400;
      throw err;
    }

    let remaining = need;
    const rows = await tx.productStock.findMany({
      where: { productId, currentStock: { gt: 0 } },
      orderBy: { currentStock: 'desc' },
    });

    for (const row of rows) {
      if (remaining <= 0) break;
      const take = Math.min(row.currentStock, remaining);
      const newLoc = row.currentStock - take;
      await tx.productStock.update({
        where: { id: row.id },
        data: {
          currentStock: newLoc,
          availableStock: availableFromStock(newLoc, row.reservedStock || 0),
        },
      });
      remaining -= take;
    }

    if (remaining > 0) {
      const anyLocationRows = rows.length
        ? rows
        : await tx.productStock.findMany({
            where: { productId },
            orderBy: { currentStock: 'asc' },
          });
      if (!anyLocationRows.length) {
        // No location stock rows — adjust product-level only
        let newStock = previousCompanyStock - remaining;
        if (newStock < 0) {
          if (!allowNegative) {
            const err = new Error(
              `Insufficient stock${label}. On hand: ${previousCompanyStock}, Required: ${need}`
            );
            err.statusCode = 400;
            throw err;
          }
        }
        const updated = await tx.product.update({
          where: { id: productId },
          data: {
            currentStock: newStock,
            availableStock: availableFromStock(newStock, product.reservedStock || 0),
          },
        });
        return {
          previousLocationStock: previousCompanyStock,
          newLocationStock: updated.currentStock,
          product: updated,
        };
      }
      if (!allowNegative) {
        const err = new Error(
          `Insufficient stock${label}. On hand: ${previousCompanyStock}, Required: ${need}`
        );
        err.statusCode = 400;
        throw err;
      }
      const target =
        anyLocationRows[0] ||
        (await tx.productStock.findFirst({
          where: { productId },
          orderBy: { currentStock: 'asc' },
        }));
      if (target) {
        const fresh = await tx.productStock.findUnique({ where: { id: target.id } });
        const newLoc = (fresh?.currentStock || 0) - remaining;
        await tx.productStock.update({
          where: { id: target.id },
          data: {
            currentStock: newLoc,
            availableStock: availableFromStock(newLoc, fresh?.reservedStock || 0),
          },
        });
      }
    }

    const updated = await syncProductTotalStock(tx, productId);
    return {
      previousLocationStock: previousCompanyStock,
      newLocationStock: updated.currentStock,
      product: updated,
    };
  }

  if (qtyDelta > 0) {
    // Prefer default/first warehouse when returning stock without a terminal location
    const def = await tx.location.findFirst({
      where: { companyId, isDeleted: false, isActive: true, isDefault: true },
      select: { id: true },
    }) || await tx.location.findFirst({
      where: { companyId, isDeleted: false, isActive: true },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });

    if (def?.id) {
      return adjustLocationStock(tx, {
        companyId,
        productId,
        locationId: def.id,
        delta: qtyDelta,
        checkAvailable: false,
        allowNegative,
        productName,
      });
    }

    const newStock = previousCompanyStock + qtyDelta;
    const updated = await tx.product.update({
      where: { id: productId },
      data: {
        currentStock: newStock,
        availableStock: availableFromStock(newStock, product.reservedStock || 0),
      },
    });
    return {
      previousLocationStock: previousCompanyStock,
      newLocationStock: updated.currentStock,
      product: updated,
    };
  }

  return {
    previousLocationStock: previousCompanyStock,
    newLocationStock: previousCompanyStock,
    product,
  };
}

async function adjustLocationStock(
  tx,
  {
    companyId,
    productId,
    locationId,
    delta,
    reservedDelta = 0,
    checkAvailable = false,
    productName,
    allowNegative = false,
    absorbLegacyStock = true,
    fifoAuthorized = false,
  }
) {
  allowNegative = await resolveAllowNegative(tx, companyId, allowNegative);
  if (!fifoAuthorized && companyId && tx.inventoryFifoCutover &&
      await tx.inventoryFifoCutover.findUnique({ where: { companyId }, select: { companyId: true } })) {
    throw Object.assign(new Error('Use the shared FIFO posting flow for this stock operation.'), {
      statusCode: 409, code: 'FIFO_POSTING_REQUIRED',
    });
  }
  if (!locationId) {
    return adjustUnscopedStock(tx, {
      companyId,
      productId,
      delta,
      checkAvailable,
      productName,
      allowNegative,
    });
  }

  await getOrCreateProductStock(tx, {
    companyId,
    productId,
    locationId,
  });
  if (absorbLegacyStock) await absorbUnallocatedStock(tx, { productId, locationId });
  const stock = await tx.productStock.findUnique({
    where: { productId_locationId: { productId, locationId } },
  });

  const qtyDelta = Number(delta) || 0;
  const qtyReserved = Number(reservedDelta) || 0;
  const previousLocationStock = stock.currentStock;
  const label = productName ? ` for ${productName}` : '';

  if (checkAvailable && qtyDelta < 0 && qtyReserved >= 0 && !allowNegative) {
    const available = previousLocationStock - (stock.reservedStock || 0);
    if (Math.abs(qtyDelta) > available) {
      const err = new Error(
        `Insufficient available stock${label}. Available: ${available}, Reserved: ${stock.reservedStock || 0}, Required: ${Math.abs(qtyDelta)}`
      );
      err.statusCode = 400;
      throw err;
    }
  }

  // When company settings allow negative stock, keep the negative on-hand qty.
  let newLocationStock = previousLocationStock + qtyDelta;
  if (newLocationStock < 0 && !allowNegative) {
    const others = await tx.productStock.findMany({
      where: { productId, currentStock: { gt: 0 }, locationId: { not: locationId } },
      include: { location: { select: { name: true } } },
    });
    const hint = others.length
      ? ` Stock is at: ${others.map((o) => `${o.location?.name || 'location'} (${o.currentStock})`).join(', ')}.`
      : '';
    const err = new Error(
      `Insufficient stock${label} at this location. On hand: ${previousLocationStock}, Required: ${Math.abs(qtyDelta)}.${hint}`
    );
    err.statusCode = 400;
    throw err;
  }

  const newReserved = Math.max(0, (stock.reservedStock || 0) + qtyReserved);
  const newAvailable = availableFromStock(newLocationStock, newReserved);

  // Concurrency-safe stock write: reject if another txn changed on-hand since read
  // (prevents oversell under concurrent POS checkouts).
  if (checkAvailable && qtyDelta < 0 && !allowNegative) {
    const guarded = await tx.productStock.updateMany({
      where: {
        id: stock.id,
        currentStock: previousLocationStock,
        reservedStock: stock.reservedStock,
      },
      data: {
        currentStock: newLocationStock,
        reservedStock: newReserved,
        availableStock: newAvailable,
      },
    });
    if (guarded.count !== 1) {
      const err = new Error(
        `Stock changed concurrently${label}. Please retry the sale.`
      );
      err.statusCode = 409;
      err.code = 'STOCK_CONFLICT';
      throw err;
    }
  } else {
    await tx.productStock.update({
      where: { id: stock.id },
      data: {
        currentStock: newLocationStock,
        reservedStock: newReserved,
        availableStock: newAvailable,
      },
    });
  }

  const product = await syncProductTotalStock(tx, productId);

  return {
    previousLocationStock,
    newLocationStock,
    previousReserved: stock.reservedStock || 0,
    newReserved,
    product,
  };
}

/**
 * Reserve stock at location (sales order) without changing physical stock.
 */
async function reserveLocationStock(tx, { companyId, productId, locationId, qty }) {
  const stock = await getOrCreateProductStock(tx, {
    companyId,
    productId,
    locationId,
  });
  const available = (stock.currentStock || 0) - (stock.reservedStock || 0);
  if (qty > available) {
    const err = new Error('Insufficient available stock at this location');
    err.statusCode = 400;
    throw err;
  }
  const newReserved = (stock.reservedStock || 0) + qty;
  await tx.productStock.update({
    where: { id: stock.id },
    data: {
      reservedStock: newReserved,
      availableStock: availableFromStock(stock.currentStock, newReserved),
    },
  });
  return syncProductTotalStock(tx, productId);
}

async function releaseLocationReservation(
  tx,
  { companyId, productId, locationId, qty }
) {
  const stock = await getOrCreateProductStock(tx, {
    companyId,
    productId,
    locationId,
  });
  const newReserved = Math.max(0, (stock.reservedStock || 0) - qty);
  await tx.productStock.update({
    where: { id: stock.id },
    data: {
      reservedStock: newReserved,
      availableStock: availableFromStock(stock.currentStock, newReserved),
    },
  });
  return syncProductTotalStock(tx, productId);
}

/**
 * Migrate legacy Product.currentStock into default location ProductStock rows.
 */
async function backfillCompanyLocationStock(companyId, userId) {
  const location = await ensureDefaultLocation(prisma, companyId, userId);
  const products = await prisma.product.findMany({
    where: { companyId, isActive: true },
    select: {
      id: true,
      currentStock: true,
      reservedStock: true,
      availableStock: true,
      minimumStock: true,
      reorderLevel: true,
    },
  });

  for (const p of products) {
    const agg = await prisma.productStock.aggregate({
      where: { productId: p.id },
      _sum: { currentStock: true, reservedStock: true },
    });
    const allocated = agg._sum.currentStock || 0;
    const unallocated = (p.currentStock || 0) - allocated;
    if (unallocated <= 0) continue;

    const existing = await prisma.productStock.findUnique({
      where: {
        productId_locationId: { productId: p.id, locationId: location.id },
      },
    });
    if (existing) {
      const newCurrent = existing.currentStock + unallocated;
      const newReserved =
        (existing.reservedStock || 0) +
        Math.max(0, (p.reservedStock || 0) - (agg._sum.reservedStock || 0));
      await prisma.productStock.update({
        where: { id: existing.id },
        data: {
          currentStock: newCurrent,
          reservedStock: newReserved,
          availableStock: Math.max(0, newCurrent - newReserved),
        },
      });
      continue;
    }

    await prisma.productStock.create({
      data: {
        companyId,
        productId: p.id,
        locationId: location.id,
        currentStock: unallocated,
        reservedStock: Math.max(0, (p.reservedStock || 0) - (agg._sum.reservedStock || 0)),
        availableStock: Math.max(
          0,
          unallocated - Math.max(0, (p.reservedStock || 0) - (agg._sum.reservedStock || 0))
        ),
        minimumStock: p.minimumStock || 0,
        reorderLevel: p.reorderLevel || 0,
      },
    });
  }

  return location;
}

module.exports = {
  ensureDefaultLocation,
  resolveLocationId,
  resolveLocationIdRequired,
  getOrCreateProductStock,
  absorbUnallocatedStock,
  getLocationAvailability,
  syncProductTotalStock,
  adjustLocationStock,
  adjustUnscopedStock,
  reserveLocationStock,
  releaseLocationReservation,
  backfillCompanyLocationStock,
};
