'use strict';

// Preview: node scripts/repair-alnoor-vyb-units.js /path/to/extracted.vyp
// Apply: add --apply after reviewing the counts.
require('dotenv').config({ quiet: true });
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const prisma = require('../prisma/client');
const { normalizeUnitCode } = require('../warehouse/services/productUomService');

const companyId = '9e48116d-55e6-4fd5-ae9a-7fb73c124fff';

function previousUnitName(id, name) {
  const names = {
    1: 'Pcs', 2: 'Bag', 3: 'Bundle', 4: 'Box', 5: 'Bottle', 6: 'Can',
    7: 'Carton', 8: 'Dozen', 9: 'Gram', 10: 'Kg', 11: 'Litre', 12: 'ml',
    13: 'Meter', 14: 'Numbers', 15: 'Pack', 16: 'Pair', 18: 'Roll',
    23: 'Jar', 24: 'Set', 26: 'Card', 27: 'Display', 29: 'Pouch',
  };
  return names[id] || name?.trim() || '';
}

async function main() {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL).hostname)) {
    throw new Error('Select the local catalog database.');
  }
  const file = process.argv[2];
  if (!file) throw new Error('Provide the extracted SQLite backup.');
  const source = JSON.parse(execFileSync('sqlite3', ['-readonly', '-json', file, `
    SELECT i.item_id, i.base_unit_id, i.secondary_unit_id, b.unit_name AS base_name,
      b.unit_short_name AS base_code, s.unit_name AS secondary_name,
      s.unit_short_name AS secondary_code, m.conversion_rate
    FROM kb_items i
    JOIN kb_item_units b ON b.unit_id = i.base_unit_id
    LEFT JOIN kb_item_units s ON s.unit_id = i.secondary_unit_id
    LEFT JOIN kb_item_units_mapping m ON m.unit_mapping_id = i.unit_mapping_id
      AND m.base_unit_id = i.base_unit_id AND m.secondary_unit_id = i.secondary_unit_id
  `], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }) || '[]');
  const productUnits = new Map(source.map(row => [`CSV-${row.item_id}`, row]));
  const products = await prisma.product.findMany({
    where: { companyId, productId: { startsWith: 'CSV-' } },
    select: {
      id: true, productId: true, updatedAt: true, stockUnitName: true,
      salesUnitName: true, purchaseUnitName: true, salesConversionFactor: true, purchaseConversionFactor: true,
      productUnits: { select: { id: true, unitName: true, unitCode: true, conversionFactor: true, isBase: true } },
    },
  });
  const bin = await prisma.pOSBinEntry.findMany({
    where: { companyId, kind: 'items' }, select: { entityId: true },
  });
  const binned = new Set(bin.map(entry => entry.entityId));
  const updates = [];
  let missingSource = 0;
  let invalidConversion = 0;
  let customized = 0;
  for (const product of products) {
    const row = productUnits.get(product.productId);
    if (!row) { missingSource++; continue; }
    if (binned.has(product.id)) continue;
    const base = row.base_name.trim();
    const secondary = row.secondary_name?.trim();
    const rate = Number(row.conversion_rate);
    if (secondary && (!Number.isFinite(rate) || rate <= 0)) invalidConversion++;
    const alternate = rate > 0 && secondary && secondary.toLowerCase() !== base.toLowerCase() ? secondary : null;
    const stockNames = new Set(['Pcs', base, previousUnitName(row.base_unit_id, base)]);
    const alternateNames = new Set([alternate, previousUnitName(row.secondary_unit_id, secondary)]);
    const baseRow = product.productUnits.find(unit => unit.isBase);
    const otherRows = product.productUnits.filter(unit => !unit.isBase);
    const fallbackNames = [product.stockUnitName, product.salesUnitName, product.purchaseUnitName];
    if (fallbackNames.some(name => name && !stockNames.has(name)) ||
        product.salesConversionFactor !== 1 || product.purchaseConversionFactor !== 1 ||
        (baseRow && (!stockNames.has(baseRow.unitName) || baseRow.conversionFactor !== 1)) ||
        product.productUnits.length > (baseRow ? 2 : 1) ||
        otherRows.some(unit => !alternate || !alternateNames.has(unit.unitName) ||
          Math.abs(unit.conversionFactor - 1 / rate) > 1e-9)) {
      customized++;
      continue;
    }
    const alternateRow = otherRows[0];
    const baseCode = row.base_code?.trim() || normalizeUnitCode(base);
    const alternateCode = alternate ? row.secondary_code?.trim() || normalizeUnitCode(alternate) : null;
    if (fallbackNames.every(name => name === base) && baseRow?.unitName === base &&
        baseRow.unitCode === baseCode && (!alternate ||
          (alternateRow?.unitName === alternate && alternateRow.unitCode === alternateCode))) continue;
    updates.push({
      product_id: product.id, version: product.updatedAt.toISOString(),
      base_id: baseRow?.id || randomUUID(), base_name: base, base_code: baseCode,
      alternate_id: alternateRow?.id || randomUUID(), alternate_name: alternate,
      alternate_code: alternateCode, factor: alternate ? 1 / rate : null,
    });
  }
  console.log({
    matched: products.length - missingSource,
    unitsToRepair: updates.length,
    withAlternateUnit: updates.filter(row => row.alternate_name).length,
    invalidConversionsSkipped: invalidConversion,
    customizedSkipped: customized,
    apply: process.argv.includes('--apply'),
  });
  if (!process.argv.includes('--apply') || !updates.length) return;

  await prisma.$transaction(async tx => {
    await tx.$executeRaw`CREATE TEMP TABLE vyb_unit_repair ON COMMIT DROP AS
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb)
      AS x(product_id text, version timestamp, base_id text, base_name text, base_code text,
        alternate_id text, alternate_name text, alternate_code text, factor double precision)`;
    const count = await tx.$executeRaw`
      UPDATE products p SET stock_unit_name = r.base_name, sales_unit_name = r.base_name,
        purchase_unit_name = r.base_name, updated_at = clock_timestamp() AT TIME ZONE 'UTC'
      FROM vyb_unit_repair r WHERE p.id = r.product_id AND p.company_id = ${companyId}
        AND p.updated_at = r.version`;
    if (count !== updates.length) throw new Error('Catalog changed during repair. Run the preview again.');
    await tx.$executeRaw`
      INSERT INTO product_units (id, company_id, product_id, unit_name, unit_code, conversion_factor,
        is_base, is_default_sale, is_default_purchase, sort_order, updated_at)
      SELECT base_id, ${companyId}, product_id, base_name, base_code, 1, true, true, true, 0, now() AT TIME ZONE 'UTC'
      FROM vyb_unit_repair
      ON CONFLICT (id) DO UPDATE SET unit_name = EXCLUDED.unit_name, unit_code = EXCLUDED.unit_code,
        is_default_sale = true, is_default_purchase = true, updated_at = EXCLUDED.updated_at`;
    await tx.$executeRaw`
      INSERT INTO product_units (id, company_id, product_id, unit_name, unit_code, conversion_factor,
        is_base, is_default_sale, is_default_purchase, sort_order, updated_at)
      SELECT alternate_id, ${companyId}, product_id, alternate_name, alternate_code, factor, false, false, false, 1, now() AT TIME ZONE 'UTC'
      FROM vyb_unit_repair WHERE alternate_name IS NOT NULL
      ON CONFLICT (id) DO UPDATE SET unit_name = EXCLUDED.unit_name, unit_code = EXCLUDED.unit_code,
        updated_at = EXCLUDED.updated_at`;
  }, { isolationLevel: 'Serializable', timeout: 30000 });
  console.log('Catalog units repaired.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
