const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { readStockLedger, postingQuantity } = require('../warehouse/services/stockLedgerService');

test('ledger uses base units and recognizes legacy issues with positive quantities', () => {
  assert.equal(postingQuantity({ type: 'Purchase Return', quantity: 2 }), -2);
  assert.equal(postingQuantity({ type: 'stock_in', quantity: 3, baseQuantity: 36 }), 36);
});

const { grnReceiptUnitCost } = require('../warehouse/services/grnReceiptCost');
const { postStockMovement } = require('../warehouse/services/stockPostingService');
const Delivery = require('../warehouse/models/Delivery');
const GoodsReceiving = require('../warehouse/models/GoodsReceiving');
const { productionReceiptCost } = require('../utils/manufacturingWorkflow');

test('GRN cost uses the source discount and base-currency exchange rate', () => {
  const grn = { purchaseOrderId: 'po1', exchangeRate: 280 };
  assert.equal(grnReceiptUnitCost(grn, { unitPrice: 100, purchaseOrderItem: { discount: 10 } }), 25200);
  assert.equal(grnReceiptUnitCost(grn, {
    unitPrice: 100,
    purchaseOrderItem: { discount: 10, purchaseOrder: { id: 'po2', exchangeRate: 1 } },
  }), 90);
});

test('finished-goods valuation prefers recorded material issues over the BOM estimate', async () => {
  const tx = { stockMovement: { findMany: async () => [{ totalValue: 15090 }] } };
  const order = { orderNumber: 'MFG-TEST', bom: { quantity: 1, totalEstimatedCost: 15130 } };
  assert.deepEqual(await productionReceiptCost(tx, 'company', order, 1, 1), {
    unitCost: 15090, costBasis: 'recorded material issues',
  });
});

const databaseUrl = process.env.STOCK_LEDGER_TEST_DATABASE_URL;

test('posting cutoff, FIFO transfers, quiet periods and pagination use the same ledger', {
  skip: !databaseUrl && 'Set STOCK_LEDGER_TEST_DATABASE_URL to a seeded PostgreSQL test database.',
}, async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    await prisma.$transaction(async (tx) => {
      // Exercise timestamp handling when the database session timezone differs from report UTC.
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Karachi'`;
      const item = await tx.product.findFirst({
        where: { companyId: { not: null } }, select: { id: true, companyId: true },
      });
      assert.ok(item, 'Seed a company product before running this test.');
      // Shadow the movement table for this connection only.
      await tx.$executeRaw`CREATE TEMP TABLE stock_movements
        (LIKE public.stock_movements INCLUDING DEFAULTS) ON COMMIT DROP`;

      async function post(id, date, type, quantity, cost, location, reference, status = 'Completed') {
        await tx.$executeRaw`
          INSERT INTO stock_movements
            (id, product_id, product_name, location_id, type, quantity, previous_stock,
             new_stock, unit_cost, movement_date, created_at, updated_at, reason, reference, status,
             company_id, created_by)
          VALUES (${id}, ${item.id}, 'Test item', ${location}, ${type}, ${quantity}, 0, 0, ${cost},
                  ${date}::timestamp, '2026-07-11', CURRENT_TIMESTAMP, 'Test', ${reference},
                  ${status}, ${item.companyId}, 'fixture')`;
      }

      await post('opening', '2026-05-01', 'stock_in', 10, 10, 'warehouse-a', 'OPEN');
      await post('receipt', '2026-06-01', 'stock_in', 10, 20, 'warehouse-a', 'GRN');
      await post('issue', '2026-06-02', 'Delivery', -6, null, 'warehouse-a', 'DN');
      await post('transfer-in', '2026-06-03', 'transfer_in', 5, null, 'warehouse-b', 'TRF');
      await post('transfer-out', '2026-06-03', 'transfer_out', -5, null, 'warehouse-a', 'TRF');
      await post('draft', '2026-06-04', 'stock_in', 900, 20, 'warehouse-a', 'DRAFT', 'Pending');

      const filters = { productId: item.id, costing: 'fifo', startDate: '2026-06-01', endDate: '2026-06-30' };
      const report = await readStockLedger(tx, item.companyId, { ...filters, export: 'all' });
      assert.deepEqual(report.data.map((row) => row.id), ['receipt', 'issue', 'transfer-out', 'transfer-in']);
      assert.equal(report.summary.openingBalance, 10);
      assert.equal(report.summary.closingBalance, 14);
      assert.equal(report.summary.openingValue, 100);
      assert.equal(report.summary.closingValue, 240);
      assert.equal(report.data[1].valueChange, -60);
      assert.equal(report.data[3].balanceValue, 60);

      const warehouse = await readStockLedger(tx, item.companyId, { ...filters, locationId: 'warehouse-b', voucher: 'trf' });
      assert.equal(warehouse.summary.closingValue, 60);
      assert.equal(warehouse.data[0].balance, 5);
      const filtered = await readStockLedger(tx, item.companyId, { ...filters, voucher: 'dn' });
      assert.equal(filtered.data.length, 1);
      assert.deepEqual(filtered.summary, report.summary);
      const quiet = await readStockLedger(tx, item.companyId, { ...filters, startDate: '2026-06-04' });
      assert.equal(quiet.data.length, 0);
      assert.equal(quiet.summary.openingBalance, 14);
      assert.equal(quiet.summary.closingValue, 240);

      await post('missing-cost', '2026-06-30T23:59:59.999Z', 'stock_in', 1, null, 'warehouse-a', 'NO-COST');
      await post('outside-period', '2026-07-01', 'stock_in', 100, 20, 'warehouse-a', 'LATER');
      const incomplete = await readStockLedger(tx, item.companyId, filters);
      assert.equal(incomplete.summary.closingBalance, 15);
      assert.equal(incomplete.summary.closingValue, null);
      assert.equal(incomplete.summary.incompleteCost, true);

      await tx.$executeRaw`
        INSERT INTO stock_movements
          (id, product_id, product_name, location_id, type, quantity, previous_stock, new_stock,
           movement_date, created_at, updated_at, reason, company_id, created_by)
        SELECT 'bulk-' || f, ${item.id}, 'Test item', 'warehouse-a', 'stock_in', 1, 0, 0,
               '2026-06-10', '2026-07-11', CURRENT_TIMESTAMP, 'Fixture', ${item.companyId}, 'fixture'
        FROM generate_series(1, 2001) AS f`;
      const page = await readStockLedger(tx, item.companyId, { ...filters, costing: 'posted', page: 5, limit: 500 });
      assert.equal(page.pagination.total, 2006);
      assert.equal(page.data.length, 6);
      assert.equal(page.data.at(-1).balance, 2011);
      await tx.$executeRaw`UPDATE stock_movements SET previous_stock = 50, new_stock = 60, created_at = '2026-07-10' WHERE id = 'opening'`;
      const reconstructed = await readStockLedger(tx, item.companyId, { ...filters, costing: 'posted', voucher: 'trf' });
      assert.equal(reconstructed.summary.openingBalance, 60);
      assert.equal(reconstructed.summary.closingBalance, 2066);
      assert.equal(reconstructed.summary.inferredOpening, true);
      assert.equal(reconstructed.data.find((row) => row.id === 'transfer-out').balance, 59);
      assert.equal(reconstructed.data.find((row) => row.id === 'transfer-in').balance, 5);
      const mixed = await readStockLedger(tx, item.companyId, {});
      assert.equal(mixed.summary.totalIn, null);
    }, { isolationLevel: 'RepeatableRead', timeout: 15000 });
  } finally {
    await prisma.$disconnect();
  }
});

test('shared posting preserves fractional quantities and rejects negative source stock', {
  skip: !databaseUrl && 'Set STOCK_LEDGER_TEST_DATABASE_URL to a seeded PostgreSQL test database.',
}, async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const rollback = new Error('Roll back fixture');
  try {
    await assert.rejects(prisma.$transaction(async (tx) => {
      const location = await tx.location.findFirstOrThrow({
        where: { isActive: true, isDeleted: false },
        select: { id: true, companyId: true, createdBy: true },
      });
      const user = await tx.user.findFirstOrThrow({
        where: { OR: [{ companyId: location.companyId }, { id: location.createdBy || '' }] },
        select: { id: true },
      });
      const item = await tx.product.create({
        data: { companyId: location.companyId, sku: `stock-test-${randomUUID()}`, name: 'Test item', costPrice: 1000, sellingPrice: 1200, createdBy: user.id },
      });
      const movement = {
        companyId: location.companyId, locationId: location.id, productId: item.id,
        productName: item.name, createdBy: user.id, reference: 'TEST-GRN', reason: 'Test posting',
      };
      const supplier = await tx.supplier.create({
        data: { name: 'Test supplier', companyId: location.companyId, createdBy: user.id },
      });
      const purchaseOrder = await tx.purchaseOrder.create({
        data: {
          orderNumber: `test-po-${randomUUID()}`, supplierId: supplier.id, supplierName: supplier.name,
          companyId: location.companyId, locationId: location.id, createdBy: user.id,
          items: { create: {
            productId: item.id, productName: item.name, sku: item.sku,
            quantity: 2, unitPrice: 1000, lineTotal: 2000,
          } },
        }, include: { items: true },
      });
      const grn = await tx.goodsReceiving.create({
        data: {
          grnNumber: `test-grn-${randomUUID()}`, purchaseOrderId: purchaseOrder.id,
          purchaseOrderNumber: purchaseOrder.orderNumber, supplierId: supplier.id,
          supplierName: supplier.name, companyId: location.companyId,
          locationId: location.id, createdBy: user.id,
          items: { create: {
            purchaseOrderItemId: purchaseOrder.items[0].id, productId: item.id, productName: item.name,
            sku: item.sku, orderedQuantity: 2, receivingQuantity: 1.25, remainingQuantity: 0.75, unitPrice: 1000,
          } },
        },
      });
      const confirmedReceipt = await GoodsReceiving.confirmReceiving(grn.id, user.id, location.companyId, tx);
      assert.equal(confirmedReceipt.status, 'Partially Received');
      await assert.rejects(GoodsReceiving.confirmReceiving(grn.id, user.id, location.companyId, tx), /already confirmed/);
      const receipt = await tx.stockMovement.findFirstOrThrow({ where: {
        companyId: location.companyId, reference: grn.grnNumber,
      } });
      assert.equal(receipt.previousStock, 0);
      assert.equal(receipt.newStock, 1.25);
      assert.equal(receipt.totalValue, 1250);

      await assert.rejects(postStockMovement(tx, {
        ...movement, type: 'transfer_out', movementType: 'TRANSFER_OUT', delta: -1.5,
        stockOptions: { checkAvailable: true, absorbLegacyStock: false },
      }), /Insufficient available stock/);

      const customer = await tx.customer.create({
        data: { customerNumber: `test-customer-${randomUUID()}`, name: 'Test customer', companyId: location.companyId, createdBy: user.id },
        select: { id: true },
      });
      const order = await tx.order.create({
        data: {
          orderNumber: `test-order-${randomUUID()}`, customerId: customer.id, customerName: 'Test',
          subtotal: 900, grandTotal: 900, createdBy: user.id, companyId: location.companyId, locationId: location.id,
          items: { create: {
            productId: item.id, productName: item.name, sku: item.sku,
            quantity: 0.75, unitPrice: 1200, totalPrice: 900,
          } },
        },
      });
      const delivery = await tx.delivery.create({
        data: {
          deliveryNumber: `test-delivery-${randomUUID()}`, deliveryDate: new Date(),
          salesOrderId: order.id, salesOrderNumber: order.orderNumber,
          customerId: customer.id, customerName: 'Test', createdBy: user.id,
          companyId: location.companyId, locationId: location.id,
          items: { create: {
            productId: item.id, productName: item.name, sku: item.sku,
            orderedQuantity: 0.75, deliveredQuantity: 0.75, remainingQuantity: 0,
          } },
        },
      });
      const confirmed = await Delivery.confirmDelivery(delivery.id, user.id, tx);
      assert.equal(confirmed.deliveryStatus, 'Delivered');
      await assert.rejects(Delivery.confirmDelivery(delivery.id, user.id, tx), /already been confirmed/);
      const issue = await tx.stockMovement.findFirstOrThrow({ where: {
        companyId: location.companyId, reference: delivery.deliveryNumber,
      } });
      assert.equal(issue.previousStock, 1.25);
      assert.equal(issue.newStock, 0.5);
      const report = await readStockLedger(tx, location.companyId, { productId: item.id, costing: 'fifo' });
      assert.equal(report.data.length, 2);
      assert.equal(report.summary.closingBalance, 0.5);
      assert.equal(report.summary.closingValue, 500);
      assert.equal(report.summary.reconciliation.difference, 0);
      throw rollback;
    }), (err) => err === rollback);
  } finally {
    await prisma.$disconnect();
  }
});
