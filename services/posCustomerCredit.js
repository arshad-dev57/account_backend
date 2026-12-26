'use strict';

// Credit tenders represent the unpaid part even on older receipts where
// paidAmount included every tender. Store credit is a different wallet.
const credit = ['Credit', 'On Account', 'On account', 'Credit to Account'];
const cents = value => Math.round(Number(value) * 100);

async function posCustomerCredit(db, companyId) {
  if (!companyId) throw new Error('Company context required');
  const tender = { paymentMethod: { in: credit, mode: 'insensitive' } };
  const refund = { companyId, refundMethod: { in: credit, mode: 'insensitive' } };
  const sales = await db.pOSSale.findMany({
    where: {
      companyId, customerId: { not: null }, status: { in: ['Completed', 'Returned'] },
      payments: { some: tender },
    },
    select: {
      id: true, customerId: true, invoiceNumber: true, createdAt: true,
      grandTotal: true, payments: { where: tender, select: { amount: true } },
      returns: { where: refund, select: { refundedAmount: true } },
    },
  });
  return sales.map(s => {
    const charge = Math.min(cents(s.grandTotal), s.payments.reduce((sum, p) => sum + cents(p.amount), 0));
    const refunded = s.returns.reduce((sum, r) => sum + cents(r.refundedAmount), 0);
    return {
      id: s.id, customerId: s.customerId, reference: s.invoiceNumber || s.id,
      createdAt: s.createdAt, charge: charge / 100, refunded: refunded / 100,
    };
  });
}
module.exports = { posCustomerCredit };
