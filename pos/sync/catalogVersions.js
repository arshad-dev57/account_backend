const prisma = require('../../prisma/client');
const { productPayload, categoryPayload, deletedProductIds } = require('./masterDataChangeLog');

const models = { products: 'product', categories: 'category', customers: 'customer', suppliers: 'supplier' };

// Older clients have a changelog cursor but may already have merged newer live
// data. Reconcile versions once instead of replaying the entire old log.
async function versions(companyId, cursor) {
  const until = new Date();
  const since = cursor?.startsWith('versions:') ? Date.parse(cursor.slice(9)) : NaN;
  // Include the boundary and recently committed writes. Clients compare versions.
  const updatedAt = Number.isFinite(since) && since <= +until
    ? { gte: new Date(since - 60000), lte: until } : { lte: until };
  const changes = { subcategories: [] };
  await Promise.all(Object.entries(models).map(async ([table, model]) => {
    const catalog = table === 'products' || table === 'categories';
    const rows = await prisma[model].findMany({
      where: { companyId, updatedAt },
      select: { id: true, updatedAt: true, ...(catalog && { syncId: true }),
        ...(table === 'categories' && { parentId: true }),
        ...(table === 'products' && { isActive: true }) },
    });
    changes[table] = [];
    const deleted = table === 'products' ? await deletedProductIds(companyId, rows) : null;
    for (const row of rows) {
      const bucket = row.parentId ? 'subcategories' : table;
      const version = [row.id, +row.updatedAt, row.syncId || null];
      if (deleted) version.push(row.isActive, deleted.has(row.id));
      changes[bucket].push(version);
    }
  }));
  return { changes, nextCursor: 'versions:' + until.toISOString() };
}

async function records(companyId, table, ids) {
  const model = table === 'subcategories' ? 'category' : Object.hasOwn(models, table) && models[table];
  if (!model || !Array.isArray(ids) || ids.length > 200 || ids.some(id => typeof id !== 'string')) {
    throw Object.assign(new Error('Invalid catalog batch'), { status: 400 });
  }
  const rows = await prisma[model].findMany({
    where: { companyId, id: { in: ids } },
    ...(model === 'supplier' && { include: { currency: true } }),
    ...(model === 'product' && { include: {
      category: { select: { id: true, parentId: true } }, productUnits: true,
    } }),
  });
  if (model === 'product') {
    const deleted = await deletedProductIds(companyId, rows);
    return rows.map(r => productPayload(r, r.category, deleted.has(r.id)));
  }
  if (model === 'category') return rows.map(r => categoryPayload(r));
  if (model === 'customer') {
    const { attachOpeningReceivables } = require('../../services/customerReceivableService');
    const customers = await attachOpeningReceivables(rows, companyId);
    return customers.map(r => r.isDeleted || !r.isActive
      ? { id: r.id, isDeleted: true, updatedAt: r.updatedAt } : r);
  }
  return rows;
}

async function catalogCheck(req, res, next) {
  const companyId = req.user?.companyId;
  if (!companyId) return res.status(400).json({ success: false, message: 'Company required' });
  try {
    const { table, ids, cursor } = req.body || {};
    const data = table ? await records(companyId, table, ids) : await versions(companyId, cursor);
    return res.json({ success: true, data });
  } catch (err) { return next(err); }
}

module.exports = { catalogCheck, versions, records };
