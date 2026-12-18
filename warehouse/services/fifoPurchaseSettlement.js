const { roundTo } = require('./inventoryMath');
const { fifoError } = require('./fifoReplay');
const { postFifoEvent } = require('./fifoPostingService');

async function settleFifoPurchaseInvoice(tx, cutover, invoice, userId, baseAmount) {
  const sources = await tx.purchaseInvoiceSource.findMany({
    where: { invoiceId: invoice.id }, select: { goodsReceivingId: true },
  });
  const receiptIds = [...new Set([invoice.goodsReceivingId, ...sources.map((source) => source.goodsReceivingId)].filter(Boolean))];
  const receipts = await tx.goodsReceiving.findMany({
    where: { id: { in: receiptIds }, companyId: invoice.companyId, supplierId: invoice.supplierId, isDeleted: false, confirmedAt: { not: null } },
  });
  if (!receiptIds.length || receipts.length !== receiptIds.length) {
    throw fifoError('FIFO purchase invoice requires confirmed goods receipts for the same supplier.');
  }
  const accrued = await tx.inventoryFifoPosting.findMany({
    where: {
      companyId: invoice.companyId,
      movement: { reference: { in: receipts.map((receipt) => receipt.grnNumber) }, type: 'Goods Receiving' },
      input: { path: ['kind'], equals: 'receipt' },
    },
  });

  const quantities = new Map();
  for (const item of invoice.items) quantities.set(item.productId, roundTo((quantities.get(item.productId) || 0) + item.quantity));
  for (const item of accrued) {
    const product = item.input.productId;
    quantities.set(product, roundTo((quantities.get(product) || 0) - item.input.quantity));
  }
  if (!accrued.length || [...quantities.values()].some((qty) => qty !== 0)) {
    throw fifoError('The invoice quantity does not match the FIFO receipt accrual. Reconcile partial billing before posting.');
  }
  await postFifoEvent(tx, cutover, {
    postingKey: `grni-invoice:${invoice.id}`, postingDate: new Date(), userId,
    input: { kind: 'settleReceipts', sourceIds: accrued.map((row) => row.id), reference: invoice.invoiceNumber, unitCost: baseAmount },
  });
  return tx.chartOfAccount.findFirstOrThrow({
    where: { id: cutover.accounts.grni, companyId: invoice.companyId, isActive: true },
  });
}

module.exports = { settleFifoPurchaseInvoice };
