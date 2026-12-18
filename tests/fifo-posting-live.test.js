const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { approveFifoCutover } = require('../warehouse/services/fifoCutoverService');
const { postStockMovement } = require('../warehouse/services/stockPostingService');
const GoodsReceiving = require('../warehouse/models/GoodsReceiving');
const Delivery = require('../warehouse/models/Delivery');
const POSSale = require('../pos/models/POSSale');
const { postConversion, postFifoEvent, accountRoles } = require('../warehouse/services/fifoPostingService');
const { replayFifo } = require('../warehouse/services/fifoReplay');

test('unverified Tatri opening cost is not inferred from the product master', () => {
  const opening = [{ id: 'approved-quantity', productId: 'AF-0197', locationId: 'main', quantity: 50, unitCost: null }];
  const issue = { id: 'issue', input: { kind: 'issue', productId: 'AF-0197', locationId: 'main', quantity: 1 } };
  assert.throws(() => replayFifo(opening, [issue]), { code: 'FIFO_UNKNOWN_COST' });
});

const url = process.env.FIFO_TEST_DATABASE_URL;
test('FIFO movements, reposting, stock balances and GL reconcile in PostgreSQL', {
  skip: !url && 'Set FIFO_TEST_DATABASE_URL to an isolated database with the FIFO migration.',
}, async () => {
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const rollback = new Error('Rollback FIFO test company');
  try {
    await assert.rejects(prisma.$transaction(async (tx) => {
      const marker = randomUUID();
      const company = await tx.company.create({ data: { id: marker, name: 'FIFO regression' } });
      const companyId = company.id;
      const { id: userId } = await tx.user.create({
        data: { firstName: 'FIFO', lastName: 'Test', email: `fifo-${marker}@example.invalid`, password: 'unused', role: 'admin', companyId },
      });
      async function location(code) {
        return tx.location.create({ data: { companyId, name: code, code } });
      }
      async function product(sku) {
        return tx.product.create({ data: { companyId, createdBy: userId, name: sku, sku, costPrice: 999, sellingPrice: 1000 } });
      }
      const main = await location('MAIN');
      const second = await location('SECOND');
      const material = await product('RAW');
      const finished = await product('FG');
      const accounts = {};
      for (const role of accountRoles) {
        const account = await tx.chartOfAccount.create({
          data: {
            companyId, createdBy: userId, name: role, code: role,
            type: ['grni', 'conversion'].includes(role) ? 'Liability' : role === 'cogs' ? 'Expense' : 'Asset',
            balanceType: ['grni', 'conversion'].includes(role) ? 'Credit' : 'Debit',
          },
        });
        accounts[role] = account.id;
      }
      const cutover = await approveFifoCutover(tx, {
        companyId, approvedBy: userId, approvalReference: 'Zero opening balances reconciled', accounts, openings: [],
      });
      const at = (offset) => new Date(cutover.startsAt.getTime() + offset);
      async function move(key, offset, item, warehouse, delta, fifo) {
        return postStockMovement(tx, {
          companyId, createdBy: userId, productId: item.id, productName: item.name, locationId: warehouse.id,
          type: delta < 0 ? 'stock_out' : 'stock_in', delta, fifo,
          reason: key, reference: key, idempotencyKey: key, movementDate: at(offset),
          stockOptions: { checkAvailable: delta < 0 },
        });
      }
      async function reconcile(item, warehouse, quantity, value) {
        const row = await tx.productStock.findUniqueOrThrow({
          where: { productId_locationId: { productId: item.id, locationId: warehouse.id } },
        });
        const posting = await tx.inventoryFifoPosting.findFirstOrThrow({
          where: { companyId, movement: { productId: item.id, locationId: warehouse.id } },
          orderBy: [{ postingDate: 'desc' }, { sequence: 'desc' }],
        });
        assert.equal(row.currentStock, quantity);
        assert.equal(posting.result.quantity, quantity);
        assert.equal(posting.result.balanceValue, value);
      }
      async function checkGL(expected) {
        for (const [role, amount] of Object.entries(expected)) {
          const account = await tx.chartOfAccount.findUniqueOrThrow({ where: { id: accounts[role] } });
          assert.equal(account.currentBalance, amount, role);
        }
      }

      await move('GRN-A', 10, material, main, 3, { kind: 'receipt', unitCost: 10 });
      await reconcile(material, main, 3, 30);
      await checkGL({ inventory: 30, grni: 30 });
      await move('GRN-B', 30, material, main, 7, { kind: 'receipt', unitCost: 20 });
      const delivery = await move('DN', 50, material, main, -6, { kind: 'issue' });
      assert.equal(delivery.totalValue, 90);
      assert.equal((await move('DN', 50, material, main, -6, { kind: 'issue' })).id, delivery.id);
      await reconcile(material, main, 4, 80);
      await checkGL({ inventory: 80, cogs: 90, grni: 170 });

      await move('GRN-backdated', 20, material, main, 2, { kind: 'receipt', unitCost: 15 });
      await reconcile(material, main, 6, 120);
      await checkGL({ inventory: 120, cogs: 80, grni: 200 });
      const revisions = await tx.inventoryFifoRevision.findMany({
        where: { postingId: delivery.fifoPostingId }, orderBy: { createdAt: 'asc' },
      });
      assert.equal(revisions.length, 2);
      assert.equal(revisions.find((revision) => revision.previousResult)?.previousResult.amount, 90);
      assert.ok(revisions.every((revision) => revision.journalId));

      const returned = await move('RETURN', 60, material, main, 2, { kind: 'restore', sourceId: delivery.fifoPostingId });
      assert.equal(returned.totalValue, 20);
      await reconcile(material, main, 8, 140);
      await checkGL({ inventory: 140, cogs: 60 });
      const dispatch = await move('TRANSFER-OUT', 70, material, main, -3, { kind: 'dispatch', destinationId: second.id });
      await move('TRANSFER-IN', 71, material, second, 3, { kind: 'receiveTransfer', sourceId: dispatch.fifoPostingId });
      await reconcile(material, main, 5, 100);
      await reconcile(material, second, 3, 40);
      await checkGL({ inventory: 140 });

      const issue = await move('WO-ISSUE', 80, material, main, -2, { kind: 'material', productionKey: 'WO' });
      const conversion = await postConversion(tx, { companyId, productionKey: 'WO', amount: 7, postingDate: at(81), postingKey: 'WO-CONVERSION', userId });
      const fg = await move('WO-FG', 82, finished, second, 1, { kind: 'finished', productionKey: 'WO' });
      assert.equal(fg.totalValue, 47);
      await reconcile(material, main, 3, 60);
      await reconcile(finished, second, 1, 47);
      await checkGL({ inventory: 100, finished: 47, wip: 0, conversion: 7 });

      await move('WO-FG-REV', 90, finished, second, -1, { kind: 'reverseReceipt', sourceId: fg.fifoPostingId });
      await move('WO-MATERIAL-REV', 91, material, main, 2, { kind: 'restore', sourceId: issue.fifoPostingId });
      await reconcile(finished, second, 0, 0);
      await reconcile(material, main, 5, 100);
      await checkGL({ inventory: 140, finished: 0, wip: 7, conversion: 7 });
      await postFifoEvent(tx, cutover, {
        postingKey: 'conversion-cancel', postingDate: at(92), userId,
        input: { kind: 'reverseConversion', sourceId: conversion.id, productionKey: 'WO', reference: 'WO' },
      });
      await checkGL({ wip: 0, conversion: 0 });

      const merchandise = await product('RETAIL');
      const supplier = await tx.supplier.create({ data: { companyId, createdBy: userId, name: 'FIFO supplier' } });
      const po = await tx.purchaseOrder.create({
        data: {
          companyId, createdBy: userId, supplierId: supplier.id, supplierName: supplier.name,
          orderNumber: 'PO-FIFO', locationId: main.id,
          items: { create: {
            productId: merchandise.id, productName: merchandise.name, sku: merchandise.sku,
            quantity: 3, unitPrice: 12, lineTotal: 36,
          } },
        }, include: { items: true },
      });
      const receipt = await tx.goodsReceiving.create({
        data: {
          companyId, createdBy: userId, supplierId: supplier.id, supplierName: supplier.name,
          locationId: main.id, grnNumber: 'GRN-FIFO', purchaseOrderId: po.id, purchaseOrderNumber: po.orderNumber,
          items: { create: {
            productId: merchandise.id, productName: merchandise.name, sku: merchandise.sku,
            purchaseOrderItemId: po.items[0].id, orderedQuantity: 3, receivingQuantity: 3,
            remainingQuantity: 0, unitPrice: 12,
          } },
        },
      });
      assert.equal((await GoodsReceiving.confirmReceiving(receipt.id, userId, companyId, tx)).status, 'Fully Received');
      await assert.rejects(GoodsReceiving.confirmReceiving(receipt.id, userId, companyId, tx), /already confirmed/);
      await reconcile(merchandise, main, 3, 36);
      await checkGL({ inventory: 176, grni: 236 });

      const customer = await tx.customer.create({
        data: { companyId, createdBy: userId, name: 'FIFO buyer', customerNumber: marker },
      });
      const order = await tx.order.create({
        data: {
          companyId, createdBy: userId, orderNumber: 'SO-FIFO', locationId: main.id,
          customerId: customer.id, customerName: customer.name, subtotal: 20, grandTotal: 20,
          items: { create: {
            productId: merchandise.id, productName: merchandise.name, sku: merchandise.sku,
            quantity: 1, unitPrice: 20, totalPrice: 20,
          } },
        },
      });
      const document = await tx.delivery.create({
        data: {
          companyId, createdBy: userId, deliveryNumber: 'DN-FIFO', deliveryDate: new Date(), locationId: main.id,
          customerId: customer.id, customerName: customer.name, salesOrderId: order.id, salesOrderNumber: order.orderNumber,
          items: { create: {
            productId: merchandise.id, productName: merchandise.name, sku: merchandise.sku,
            orderedQuantity: 1, deliveredQuantity: 1, remainingQuantity: 0,
          } },
        },
      });
      await Delivery.confirmDelivery(document.id, userId, tx);
      await assert.rejects(Delivery.confirmDelivery(document.id, userId, tx), /already been confirmed/);
      await reconcile(merchandise, main, 2, 24);
      await checkGL({ inventory: 164, cogs: 72 });
      await Delivery.cancelFifoDelivery({ id: document.id, companyId, userId, reason: 'Returned shipment' }, tx);
      await reconcile(merchandise, main, 3, 36);
      await checkGL({ inventory: 176, cogs: 60 });

      const terminal = await tx.pOSTerminal.create({
        data: { companyId, createdBy: userId, name: 'FIFO terminal', code: 'TEST', locationId: main.id },
      });
      const shift = await tx.pOSShift.create({
        data: { companyId, terminalId: terminal.id, cashierId: userId, openingCash: 0 },
      });
      const saleData = {
        id: randomUUID(), companyId, createdBy: userId, shiftId: shift.id, terminalId: terminal.id,
        items: [{ productId: merchandise.id, productName: merchandise.name, sku: merchandise.sku, quantity: 2, unitPrice: 20 }],
        payments: [{ paymentMethod: 'Cash', amount: 40 }], allowMissingSalesAgent: true,
      };
      const pos = await POSSale.completeSale(saleData, tx);
      assert.equal((await POSSale.completeSale(saleData, tx)).duplicate, true);
      await reconcile(merchandise, main, 1, 12);
      await checkGL({ inventory: 152, cogs: 84 });
      await POSSale.voidSale({ saleId: pos.sale.id, companyId, createdBy: userId, reason: 'Test void' }, tx);
      await reconcile(merchandise, main, 3, 36);
      await checkGL({ inventory: 176, cogs: 60 });
      await assert.rejects(move('oversell', 100, material, main, -6, { kind: 'issue' }), /Insufficient/);
      await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
      throw rollback;
    }, { timeout: 90000 }), (error) => error === rollback);
  } finally {
    await prisma.$disconnect();
  }
});
