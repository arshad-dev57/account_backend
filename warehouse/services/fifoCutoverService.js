const { randomUUID } = require('node:crypto');
const { accountRoles, lockCompany } = require('./fifoPostingService');
const { fifoError, stockKey } = require('./fifoReplay');
const { roundTo } = require('./inventoryMath');

async function approveFifoCutover(tx, { companyId, approvedBy, approvalReference, accounts, openings }) {
  await lockCompany(tx, companyId);
  if (!approvalReference?.trim() || !Array.isArray(openings) || !accounts) {
    throw fifoError('An approval reference, verified opening layers and GL accounts are required.');
  }
  const approver = await tx.user.findFirst({
    where: {
      id: approvedBy, isActive: true,
      OR: [{ companyId, role: { in: ['admin', 'owner', 'super_admin'] } },
        { memberships: { some: { companyId, isActive: true, OR: [{ isOwner: true }, { role: 'admin' }] } } }],
    },
    select: { id: true },
  });
  if (!approver) throw fifoError('FIFO opening approval requires an active company administrator.');
  const existing = await tx.inventoryFifoCutover.findUnique({ where: { companyId } });
  if (existing) throw fifoError('FIFO has already been approved for this company.');

  const accountIds = [...new Set(accountRoles.map((role) => accounts[role]))];
  if (accountIds.includes(undefined) || accountIds.length !== accountRoles.length) {
    throw fifoError('Provide separate accounts for inventory, finished goods, WIP, COGS, GRNI and conversion.');
  }
  const glAccounts = await tx.chartOfAccount.findMany({
    where: { companyId, id: { in: accountIds }, isActive: true },
  });
  if (glAccounts.length !== accountRoles.length) throw fifoError('Invalid or inactive FIFO accounts.');

  const byWarehouse = new Map();
  const totals = { inventory: 0, finished: 0 };
  const layers = openings.map((layer) => {
    const { productId, locationId, quantity, unitCost, sourceReference, assetRole = 'inventory' } = layer;
    if (!sourceReference?.trim() || !productId || !locationId || !Number.isFinite(quantity) ||
        quantity <= 0 || !Number.isFinite(unitCost) || unitCost < 0 || !(assetRole in totals)) {
      throw fifoError('Each opening layer requires a source reference, verified unit cost and positive base quantity.', 'FIFO_UNKNOWN_COST');
    }
    const key = stockKey(productId, locationId);
    byWarehouse.set(key, roundTo((byWarehouse.get(key) || 0) + quantity));
    totals[assetRole] += quantity * unitCost;
    return { id: randomUUID(), productId, locationId, quantity, unitCost, assetRole, sourceReference };
  });

  const stocks = await tx.productStock.findMany({
    where: { companyId },
    select: { productId: true, locationId: true, currentStock: true },
  });
  const allocated = new Map();
  for (const stock of stocks) {
    const key = stockKey(stock.productId, stock.locationId);
    if (roundTo(stock.currentStock) !== (byWarehouse.get(key) || 0)) {
      throw fifoError('Opening layers do not reconcile to every warehouse on-hand balance.');
    }
    byWarehouse.delete(key);
    allocated.set(stock.productId, roundTo((allocated.get(stock.productId) || 0) + stock.currentStock));
  }
  if (byWarehouse.size) throw fifoError('Opening layers reference stock outside this company.');
  const products = await tx.product.findMany({ where: { companyId }, select: { id: true, currentStock: true } });
  if (products.some((product) => roundTo(product.currentStock) !== (allocated.get(product.id) || 0))) {
    throw fifoError('Company stock includes quantities that are not reconciled to warehouses.');
  }
  for (const [role, expected] of Object.entries({ ...totals, wip: 0, grni: 0 })) {
    const account = glAccounts.find((row) => row.id === accounts[role]);
    if (roundTo(account.currentBalance, 2) !== roundTo(expected, 2)) {
      throw fifoError(`Opening valuation does not reconcile to the ${role} general ledger account.`);
    }
  }

  const startsAt = new Date();
  const future = await tx.stockMovement.count({
    where: { companyId, status: 'Completed', movementDate: { gte: startsAt } },
  });
  if (future) throw fifoError('Existing future-dated stock movements must be reconciled before FIFO cutover.');
  await tx.companyInventorySetting.upsert({
    where: { companyId },
    create: { companyId, valuationMethod: 'FIFO', allowNegativeStock: false },
    update: { valuationMethod: 'FIFO', allowNegativeStock: false },
  });
  return tx.inventoryFifoCutover.create({
    data: { companyId, startsAt, approvedBy, approvalReference, accounts, openings: layers },
  });
}

module.exports = { approveFifoCutover };
