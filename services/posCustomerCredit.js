'use strict';

// Credit tenders represent the unpaid part even on older receipts where
// paidAmount included every tender. Store credit is a different wallet.

async function posCustomerCredit(db, companyId, customerIds) {
  if (!companyId) throw new Error('Company context required');
  const { saleEntries } = require('../pos/controllers/partyLedger');
  const sales = await db.pOSSale.findMany({
    where: {
      companyId, customerId: customerIds ? {in:customerIds} : { not: null }, status: { in: ['Completed', 'Returned'] },
      invoiceId: null,
    },
    select: {
      id: true, customerId: true, invoiceNumber: true, createdAt: true,
      grandTotal: true, paidAmount: true, changeAmount: true, payments: true,
      returns: { where: { companyId } },
    },
  });
  return sales.map(s => {
    const [invoice, ...activity] = saleEntries([{ ...s, items: [] }]);
    const receipt = activity.find(row => row.id === 'receipt:' + s.id);
    const charge = invoice.debit - (receipt?.credit || 0);
    const refunded = activity.filter(row => row !== receipt)
      .reduce((sum, row) => sum + row.credit - row.debit, 0);
    return {
      id: s.id, customerId: s.customerId, reference: s.invoiceNumber || s.id,
      createdAt: s.createdAt, charge: charge / 100, refunded: refunded / 100,
    };
  }).filter(row => row.charge || row.refunded);
}
module.exports = { posCustomerCredit };
