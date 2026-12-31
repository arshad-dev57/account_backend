'use strict';

// Preview: node scripts/repair-alnoor-vyb-categories.js /path/to/extracted.vyp
// Add --apply to write the categories and item statuses to the local Al-Noor catalog.
require('dotenv').config({ quiet: true });
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const prisma = require('../prisma/client');

const companyId = '9e48116d-55e6-4fd5-ae9a-7fb73c124fff';

async function main() {
  const url = new URL(process.env.DATABASE_URL);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Select the local catalog database.');
  }
  const file = process.argv[2];
  if (!file) throw new Error('Provide the extracted SQLite backup.');
  const read = sql => JSON.parse(execFileSync('sqlite3', ['-readonly', '-json', file, sql], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  }) || '[]');
  const categories = read(`
    SELECT item_category_id AS source_id, trim(item_category_name) AS name
    FROM kb_item_categories WHERE trim(item_category_name) <> ''
    ORDER BY source_id
  `);
  const items = read(`
    SELECT 'CSV-' || i.item_id AS source_id, i.item_type, i.item_is_active,
      COALESCE((SELECT m.category_id FROM kb_item_categories_mapping m
        JOIN kb_item_categories c ON c.item_category_id = m.category_id
        WHERE m.item_id = i.item_id ORDER BY m.id LIMIT 1), c.item_category_id) AS category_id,
      (SELECT COUNT(DISTINCT m.category_id) FROM kb_item_categories_mapping m
        WHERE m.item_id = i.item_id) AS category_count
    FROM kb_items i LEFT JOIN kb_item_categories c ON c.item_category_id = i.category_id
  `);
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { name: true } });
  if (company?.name !== 'Al-Noor Stationery') throw new Error('Local Al-Noor catalog was not found.');
  const products = await prisma.product.findMany({
    where: { companyId, productId: { startsWith: 'CSV-' } },
    select: { id: true, productId: true, createdBy: true },
  });
  if (!products.length) throw new Error('No imported Al-Noor products found.');
  const sourceById = new Map(items.map(item => [item.source_id, item]));
  const matches = products.filter(p => sourceById.has(p.productId));
  const mappedItems = matches.map(p => sourceById.get(p.productId));
  const apply = process.argv.includes('--apply');
  console.log({
    categories: categories.length,
    importedItemsMatched: matches.length,
    itemsWithCategory: mappedItems.filter(item => item.category_id != null).length,
    itemsWithMultipleCategories: mappedItems.filter(item => item.category_count > 1).length,
    inactiveItems: mappedItems.filter(item => item.item_is_active === 0).length,
    serviceItems: mappedItems.filter(item => item.item_type === 2).length,
    apply,
  });
  if (!apply) return;

  const result = await prisma.$transaction(async tx => {
    const existing = await tx.category.findMany({
      where: { companyId, parentId: null }, select: { id: true, name: true, isDeleted: true },
    });
    const byName = new Map(existing.map(row => [row.name.toLowerCase(), row]));
    const categoryIds = new Map();
    let created = 0;
    for (const category of categories) {
      const match = byName.get(category.name.toLowerCase());
      if (match?.isDeleted) throw new Error(`Source category is in the deleted catalog: ${category.name}`);
      if (match) {
        categoryIds.set(category.source_id, match);
        continue;
      }
      const id = randomUUID();
      const row = await tx.category.create({ data: {
        id, syncId: id, companyId, createdBy: products[0].createdBy,
        name: category.name, slug: `vyapar-${category.source_id}`,
        code: `VYB-${category.source_id}`, path: category.name,
      } });
      categoryIds.set(category.source_id, row);
      created++;
    }
    const rows = mappedItems.map(item => {
      const category = categoryIds.get(item.category_id);
      return {
        source_id: item.source_id,
        category_id: category?.id ?? null,
        category_name: category?.name ?? null,
        active: item.item_is_active === 0 ? false : item.item_is_active === 1 ? true : null,
        product_type: item.item_type === 2 ? 'Service' : item.item_type === 1 ? 'Physical' : null,
      };
    });
    const updated = await tx.$executeRaw`
      UPDATE products p SET
        category_id = COALESCE(r.category_id, p.category_id),
        category_name = COALESCE(r.category_name, p.category_name),
        sub_category_id = CASE WHEN r.category_id IS NOT NULL AND p.category_id IS DISTINCT FROM r.category_id
          THEN NULL ELSE p.sub_category_id END,
        sub_category_name = CASE WHEN r.category_id IS NOT NULL AND p.category_id IS DISTINCT FROM r.category_id
          THEN NULL ELSE p.sub_category_name END,
        is_active = COALESCE(r.active, p.is_active),
        status = CASE WHEN r.active IS NULL THEN p.status WHEN r.active THEN 'Active' ELSE 'Inactive' END,
        product_type = COALESCE(r.product_type, p.product_type),
        track_inventory = CASE WHEN r.product_type = 'Service' THEN false
          WHEN r.product_type = 'Physical' AND p.product_type = 'Service' THEN true ELSE p.track_inventory END,
        updated_at = clock_timestamp() AT TIME ZONE 'UTC'
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
        AS r(source_id text, category_id text, category_name text, active boolean, product_type text)
      WHERE p.company_id = ${companyId} AND p.product_id = r.source_id
        AND NOT EXISTS (SELECT 1 FROM pos_bin_entries b
          WHERE b.company_id = p.company_id AND b.kind = 'items' AND b.entity_id = p.id)
        AND (p.category_id IS DISTINCT FROM COALESCE(r.category_id, p.category_id)
          OR p.is_active IS DISTINCT FROM COALESCE(r.active, p.is_active)
          OR p.product_type IS DISTINCT FROM COALESCE(r.product_type, p.product_type)
          OR (r.product_type = 'Service' AND p.track_inventory))`;
    return { created, updated };
  }, { isolationLevel: 'Serializable', timeout: 30000 });
  console.log(result);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
