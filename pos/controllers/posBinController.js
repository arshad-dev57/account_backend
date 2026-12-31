const prisma = require('../../prisma/client');
const POSSale = require('../models/POSSale');
const { productPayload } = require('../sync/masterDataChangeLog');

const kinds = ['sales', 'items'];
const managers = ['manager', 'admin', 'owner', 'superadmin', 'company_admin'];

async function recordProductChange(tx, product, isDeleted) {
  const category = product.categoryId
    ? await tx.category.findUnique({ where: { id: product.categoryId } })
    : null;
  await tx.posMasterSyncChange.create({ data: {
    companyId: product.companyId,
    entityType: 'PRODUCT',
    entityId: product.id,
    isDeleted,
    payload: productPayload(product, category, isDeleted),
  } });
}

async function list(req, res, next) {
  if (!req.user.companyId) return res.status(400).json({ success: false, message: 'Select a company first' });
  const { kind } = req.params;
  if (!kinds.includes(kind)) return res.status(400).json({ success: false, message: 'Invalid bin type' });
  try {
    const data = await prisma.pOSBinEntry.findMany({
      where: { companyId: req.user.companyId, kind, purgedAt: null },
      orderBy: [{ deletedAt: 'desc' }, { entityId: 'asc' }],
      select: { entityId: true, label: true, deletedAt: true },
    });
    return res.json({ success: true, data });
  } catch (err) { return next(err); }
}

async function moveItem(req, res) {
  const { companyId } = req.user;
  if (!companyId) return res.status(400).json({ success: false, message: 'Select a company first' });
  const { id } = req.params;
  try {
    const data = await prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({
        where: { companyId, OR: [{ id }, { syncId: id }] },
        include: { productUnits: true },
      });
      if (!product) return null;
      const key = { companyId, kind: 'items', entityId: product.id };
      const existing = await tx.pOSBinEntry.findUnique({ where: { companyId_kind_entityId: key } });
      if (existing) return { id: product.id };
      await tx.pOSBinEntry.create({
        data: { ...key, label: product.name, state: { isActive: product.isActive } },
      });
      const inactive = await tx.product.update({
        where: { id: product.id }, data: { isActive: false }, include: { productUnits: true },
      });
      await recordProductChange(tx, inactive, true);
      return { id: product.id };
    }, { isolationLevel: 'Serializable' });
    if (!data) return res.status(404).json({ success: false, message: 'Item not found' });
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(409).json({ success: false, message: err.message });
  }
}

async function setItemStatus(req, res) {
  const { companyId } = req.user;
  const { isActive } = req.body || {};
  const { id } = req.params;
  if (!companyId || typeof isActive !== 'boolean') {
    return res.status(400).json({ success: false, message: 'Select a company and an item status' });
  }
  try {
    const data = await prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { companyId, OR: [{ id }, { syncId: id }] } });
      if (!product) return null;
      const binned = await tx.pOSBinEntry.findUnique({
        where: { companyId_kind_entityId: { companyId, kind: 'items', entityId: product.id } },
      });
      const lastChange = product.isActive ? null : await tx.posMasterSyncChange.findFirst({
        where: { companyId, entityType: 'PRODUCT', entityId: product.id },
        orderBy: { id: 'desc' }, select: { isDeleted: true },
      });
      if (binned || lastChange?.isDeleted) throw new Error('Restore this item before changing its status.');
      if (product.isActive === isActive) return { id: product.id, isActive, updatedAt: product.updatedAt };
      const updated = await tx.product.update({
        where: { id: product.id },
        data: { isActive, status: isActive ? 'Active' : 'Inactive' },
        include: { productUnits: true },
      });
      await recordProductChange(tx, updated, false);
      return { id: updated.id, isActive, updatedAt: updated.updatedAt };
    }, { isolationLevel: 'Serializable' });
    if (!data) return res.status(404).json({ success: false, message: 'Item not found' });
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(409).json({ success: false, message: err.message });
  }
}

function change(purge) {
  return async (req, res) => {
    if (!req.user.companyId) return res.status(400).json({ success: false, message: 'Select a company first' });
    const { kind, id } = req.params;
    if (!kinds.includes(kind)) return res.status(400).json({ success: false, message: 'Invalid bin type' });
    if (kind === 'sales' && !managers.includes(String(req.user.role || '').toLowerCase())) {
      return res.status(403).json({ success: false, message: 'Only managers or admins can change sales in Bin' });
    }
    const key = { companyId: req.user.companyId, kind, entityId: id };
    const where = { companyId_kind_entityId: key };
    try {
      await prisma.$transaction(async tx => {
        const entry = await tx.pOSBinEntry.findUnique({ where });
        if (purge && entry?.purgedAt) return;
        if (!entry || entry.purgedAt) throw new Error('Record no longer in Bin');
        if (purge) {
          if (kind === 'sales') {
            await tx.restaurantOrder.updateMany({ where: { posSaleId: id }, data: { posSaleId: null } });
            await tx.pOSSale.delete({ where: { id } });
          }
          // Catalog identities remain available to historical invoices and stock records.
          await tx.pOSBinEntry.update({ where, data: { purgedAt: new Date(), state: {}, label: '' } });
        } else {
          if (kind === 'sales') {
            await POSSale.restoreBinnedSale(tx, entry, req.user.id);
          } else {
            const product = await tx.product.update({
              where: { id }, data: { isActive: entry.state.isActive }, include: { productUnits: true },
            });
            await recordProductChange(tx, product, false);
          }
          await tx.pOSBinEntry.delete({ where });
        }
      }, { isolationLevel: 'Serializable', timeout: 30000 });
      return res.json({ success: true });
    } catch (err) {
      return res.status(409).json({ success: false, message: err.message });
    }
  };
}

module.exports = { list, moveItem, setItemStatus, restore: change(false), purge: change(true) };
