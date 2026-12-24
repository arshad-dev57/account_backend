/**
 * One-off local import: accounting-web-app/items.csv → Al-Noor Stationery.
 * Usage: node scripts/import-alnoor-items-csv.js
 */
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const prisma = require('../prisma/client');

const COMPANY_ID = '9e48116d-55e6-4fd5-ae9a-7fb73c124fff';
const USER_ID = 'e45781d5-52a8-439d-bff6-b6236802748b';
const LOCATION_ID = '37064ff3-9697-4afb-a1db-dcbda87cceb3';
const CSV_PATH = path.resolve(__dirname, '../../accounting-web-app/items.csv');

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function num(v, fallback = 0) {
  const n = Number(String(v ?? '').trim());
  return Number.isFinite(n) ? n : fallback;
}

function discountTypeOf(raw) {
  return String(raw ?? '').trim() === '0' ? 'Amount' : 'Percentage';
}

async function main() {
  const company = await prisma.company.findUnique({ where: { id: COMPANY_ID } });
  if (!company) throw new Error('Al-Noor Stationery company not found');
  const location = await prisma.location.findFirst({
    where: { id: LOCATION_ID, companyId: COMPANY_ID, isDeleted: false },
  });
  if (!location) throw new Error('Al-Noor location not found');

  await prisma.companyInventorySetting.upsert({
    where: { companyId: COMPANY_ID },
    create: {
      id: randomUUID(),
      companyId: COMPANY_ID,
      allowNegativeStock: true,
      updatedAt: new Date(),
    },
    update: { allowNegativeStock: true },
  });

  const raw = fs.readFileSync(CSV_PATH, 'utf8');
  const table = parseCsv(raw);
  const headers = table[0].map((h) => String(h || '').trim());
  const idx = Object.fromEntries(headers.map((h, i) => [h, i]));
  const get = (row, key) => {
    const i = idx[key];
    return i == null ? '' : String(row[i] ?? '').trim();
  };

  const existing = await prisma.product.findMany({
    where: { companyId: COMPANY_ID },
    select: { sku: true, productId: true },
  });
  const usedSku = new Set(existing.map((p) => String(p.sku || '').toUpperCase()));
  const usedProductId = new Set(existing.map((p) => String(p.productId || '')).filter(Boolean));

  const products = [];
  const stocks = [];
  const units = [];
  let skipped = 0;

  for (let r = 1; r < table.length; r += 1) {
    const row = table[r];
    const name = get(row, 'item_name');
    if (!name) {
      skipped += 1;
      continue;
    }
    const itemId = get(row, 'item_id') || String(r);
    if (usedProductId.has(`CSV-${itemId}`)) {
      skipped += 1;
      continue;
    }
    usedProductId.add(`CSV-${itemId}`);
    const code = get(row, 'item_code');
    let sku = (code || `CSV-${itemId}`).toUpperCase().replace(/\s+/g, '-');
    if (usedSku.has(sku)) sku = `CSV-${itemId}`;
    if (usedSku.has(sku)) {
      skipped += 1;
      continue;
    }
    usedSku.add(sku);

    const costPrice = num(get(row, 'item_purchase_unit_price'));
    const sellingPrice = num(get(row, 'item_sale_unit_price'));
    const stockQty = num(get(row, 'item_stock_quantity'));
    const minStock = num(get(row, 'item_min_stock_quantity'));
    const wholesalePrice = num(get(row, 'item_wholesale_price'));
    const retailPrice = num(get(row, 'item_catalogue_sale_unit_price'), sellingPrice);
    const mrp = num(get(row, 'item_mrp'));
    const discountValue = num(get(row, 'item_discount'));
    const minWholesaleQty = num(get(row, 'item_min_wholesale_qty'));
    const description = get(row, 'item_description') || get(row, 'item_catalogue_description') || '';
    const locationName = get(row, 'item_location') || 'A-1-B1';
    const hs = get(row, 'item_hsn_sac_code');
    const hsCode = /^\d{6,10}$/.test(hs.replace(/\./g, '')) ? hs : null;
    const id = randomUUID();
    const now = new Date();

    products.push({
      id,
      productId: `CSV-${itemId}`,
      name,
      sku,
      description,
      costPrice,
      sellingPrice,
      retailPrice,
      wholesalePrice,
      mrp,
      discountType: discountTypeOf(get(row, 'item_discount_type')),
      discountValue,
      minWholesaleQty,
      discountOnMrpSp: num(get(row, 'item_dis_on_mrp_for_sp')),
      discountOnMrpWp: num(get(row, 'item_dis_on_mrp_for_wp')),
      currentStock: stockQty,
      availableStock: stockQty,
      openingStock: stockQty,
      minimumStock: minStock,
      maximumStock: Math.max(100, Math.abs(stockQty) || 100),
      totalValue: stockQty * costPrice,
      stockUnitName: 'Pcs',
      purchaseUnitName: 'Pcs',
      salesUnitName: 'Pcs',
      rackLocationName: locationName,
      hsCode,
      taxRate: 0,
      taxType: 'Exclusive',
      currencyCode: 'PKR',
      productType: get(row, 'item_type') === '2' ? 'Service' : 'Physical',
      itemType: 'READY_ITEM',
      showInPos: true,
      trackInventory: get(row, 'item_type') !== '2',
      status: 'Active',
      isActive: true,
      companyId: COMPANY_ID,
      createdBy: USER_ID,
      createdAt: now,
      updatedAt: now,
    });

    stocks.push({
      id: randomUUID(),
      companyId: COMPANY_ID,
      productId: id,
      locationId: LOCATION_ID,
      currentStock: stockQty,
      reservedStock: 0,
      availableStock: stockQty,
      minimumStock: minStock,
      reorderLevel: minStock,
      createdAt: now,
      updatedAt: now,
    });

    units.push({
      id: randomUUID(),
      companyId: COMPANY_ID,
      productId: id,
      unitName: 'Pcs',
      unitCode: 'PCS',
      conversionFactor: 1,
      isBase: true,
      allowPurchase: true,
      allowSale: true,
      isDefaultSale: true,
      isDefaultPurchase: true,
      sellingPrice,
      purchasePrice: costPrice,
      sortOrder: 0,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
  }

  const chunk = 250;
  for (let i = 0; i < products.length; i += chunk) {
    const productChunk = products.slice(i, i + chunk);
    const stockChunk = stocks.slice(i, i + chunk);
    const unitChunk = units.slice(i, i + chunk);
    await prisma.$transaction([
      prisma.product.createMany({ data: productChunk }),
      prisma.productStock.createMany({ data: stockChunk }),
      prisma.productUnit.createMany({ data: unitChunk }),
    ]);
    process.stdout.write(`imported ${Math.min(i + chunk, products.length)}/${products.length}\n`);
  }

  const total = await prisma.product.count({ where: { companyId: COMPANY_ID, isActive: true } });
  const negative = await prisma.product.count({
    where: { companyId: COMPANY_ID, currentStock: { lt: 0 } },
  });
  console.log(JSON.stringify({
    company: company.name,
    imported: products.length,
    skipped,
    activeProducts: total,
    negativeStockItems: negative,
    allowNegativeStock: true,
  }, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
