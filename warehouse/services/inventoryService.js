const { resolveLocationId } = require('./locationService');
const { postStockMovement } = require('./stockPostingService');
const { salesItemUnitCost } = require('./salesAccountingService');

async function getConfirmedDeliveredQty(tx, { orderId, productId }) {
  if (!orderId || !productId) return 0;
  const deliveries = await tx.delivery.findMany({
    where: {
      salesOrderId: orderId,
      isDeleted: false,
      OR: [
        { confirmedAt: { not: null } },
        { deliveryStatus: 'Delivered' },
      ],
    },
    include: { items: true },
  });
  let qty = 0;
  for (const delivery of deliveries) {
    for (const item of delivery.items || []) {
      if (item.productId === productId) {
        qty += Number(item.deliveredQuantity) || 0;
      }
    }
  }
  return qty;
}

async function getIssuedByInvoiceQty(tx, { companyId, productId, orderId }) {
  if (!orderId || !productId) return 0;
  const invoices = await tx.salesInvoice.findMany({
    where: {
      orderId,
      companyId,
      invoiceStatus: { not: 'Cancelled' },
    },
    select: { invoiceNumber: true },
  });
  const refs = invoices.map((inv) => inv.invoiceNumber).filter(Boolean);
  if (!refs.length) return 0;

  const movements = await tx.stockMovement.findMany({
    where: {
      companyId,
      productId,
      reference: { in: refs },
      status: 'Completed',
      type: { in: ['stock_out', 'Sales Invoice'] },
    },
    select: { quantity: true, baseQuantity: true },
  });
  return movements.reduce((sum, row) => sum + Math.abs(Number(row.baseQuantity ?? row.quantity) || 0), 0);
}

/**
 * Physical stock-out for posted sales invoices.
 *
 * Sales Order flow: stock is reserved on SO create and physically issued only
 * when Delivery is confirmed (Delivery.confirmDelivery). Invoicing an order
 * without a delivery must NOT reduce on-hand stock.
 *
 * Manual invoices (no orderId): still stock-out on post.
 * Order-linked invoices that already have confirmed deliveries: skip here
 * (delivery already issued); do not issue undelivered invoiced qty.
 */
async function applySalesInvoiceStockOut(tx, { invoice, userId }) {
  const alreadyMoved = await tx.stockMovement.count({
    where: {
      companyId: invoice.companyId,
      reference: invoice.invoiceNumber,
      type: { in: ['stock_out', 'Sales Invoice'] },
    },
  });
  if (alreadyMoved > 0) return;

  // SO → Invoice (with or without delivery): never issue warehouse stock here.
  // Delivery confirmation is the single stock-out point for order-linked sales.
  if (invoice.orderId) {
    return;
  }

  const locationId = await resolveLocationId(
    tx,
    invoice.companyId,
    invoice.locationId || null,
    userId,
    { required: false }
  );

  for (const item of invoice.items || []) {
    if (!item.productId) continue;
    const invoicedQty = Number(item.quantity) || 0;
    if (invoicedQty <= 0) continue;

    await postStockMovement(tx, {
      productId: item.productId,
      productName: item.productName,
      type: 'stock_out',
      movementType: 'SALES_INVOICE_ISSUE',
      fifo: { kind: 'issue' },
      idempotencyKey: `sales-invoice:${invoice.id}:${item.id}`,
      delta: -invoicedQty,
      unitCost: await salesItemUnitCost(tx, item),
      uom: item.product?.stockUnitName,
      stockOptions: { checkAvailable: true },
      reason: `Sales Invoice #${invoice.invoiceNumber}`,
      reference: invoice.invoiceNumber,
      createdBy: userId || invoice.createdBy || 'SYSTEM',
      companyId: invoice.companyId,
      locationId,
      customerName: invoice.customerName || null,
    });
  }
}

/**
 * Reverse invoice stock-out movements exactly once (idempotent).
 * Restores on-hand qty for movements still tagged to this invoice reference.
 */
async function reverseSalesInvoiceStockOut(tx, { invoice, userId }) {
  const revMarker = `${invoice.invoiceNumber}-REV`;
  const already = await tx.stockMovement.count({
    where: {
      companyId: invoice.companyId,
      reference: revMarker,
      type: { in: ['stock_in', 'Sales Invoice Reversal'] },
    },
  });
  if (already > 0) return { reversed: 0, skipped: true };

  const outs = await tx.stockMovement.findMany({
    where: {
      companyId: invoice.companyId,
      reference: invoice.invoiceNumber,
      type: { in: ['stock_out', 'Sales Invoice'] },
      status: 'Completed',
    },
  });
  if (!outs.length) return { reversed: 0, skipped: false };

  const cutover = await tx.inventoryFifoCutover.findUnique({ where: { companyId: invoice.companyId } });
  let reversed = 0;
  for (const mov of outs) {
    const qty = Math.abs(Number(mov.baseQuantity ?? mov.quantity) || 0);
    if (!(qty > 0) || !mov.productId) continue;

    const original = cutover && await tx.inventoryFifoPosting.findUnique({ where: { movementId: mov.id } });
    await postStockMovement(tx, {
      productId: mov.productId,
      productName: mov.productName,
      type: 'stock_in',
      movementType: 'SALES_INVOICE_REVERSAL',
      ...(original ? { fifo: { kind: 'restore', sourceId: original.id } } : {}),
      idempotencyKey: `sales-invoice-reversal:${mov.id}`,
      delta: qty,
      unitCost: mov.totalValue != null ? Math.abs(mov.totalValue) / qty : mov.unitCost,
      uom: mov.uom,
      reversalOfId: mov.id,
      reason: `Reversal of Sales Invoice #${invoice.invoiceNumber}`,
      reference: revMarker,
      createdBy: userId || invoice.createdBy || 'SYSTEM',
      companyId: invoice.companyId,
      locationId: mov.locationId || null,
      customerName: invoice.customerName || null,
    });
    reversed += 1;
  }
  return { reversed, skipped: false };
}

module.exports = {
  getConfirmedDeliveredQty,
  getIssuedByInvoiceQty,
  applySalesInvoiceStockOut,
  reverseSalesInvoiceStockOut,
};
