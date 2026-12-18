const { Prisma } = require('@prisma/client');

function grnReceiptUnitCost(grn, item) {
  const order = item.purchaseOrderItem?.purchaseOrder;
  const discount = item.purchaseOrderItem?.discount ?? 0;
  if (item.unitPrice == null || !Number.isFinite(discount) || discount < 0 || discount > 100) return null;
  const price = new Prisma.Decimal(item.unitPrice);
  // The GRN keeps the inherited currency snapshot. Use the individual PO
  // snapshot for a line belonging to another order in a consolidated GRN.
  const snapshot = order && order.id !== grn.purchaseOrderId ? order : grn;
  const exchangeRate = snapshot.exchangeRate;
  if (snapshot.currencyId && snapshot.currencyId !== snapshot.baseCurrencyId && exchangeRate == null) return null;
  const rate = new Prisma.Decimal(exchangeRate ?? 1);
  if (!price.isFinite() || price.lt(0) || !rate.isFinite() || rate.lte(0)) return null;
  return price.mul(new Prisma.Decimal(100).minus(discount)).div(100).mul(rate).toDecimalPlaces(8).toNumber();
}

module.exports = { grnReceiptUnitCost };
