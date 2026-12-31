const test = require('node:test');
const assert = require('node:assert/strict');
require.cache[require.resolve('../prisma/client')] = { loaded: true, exports: {} };
const { posCustomerCredit } = require('../services/posCustomerCredit');
const { saleEntries } = require('../pos/controllers/partyLedger');

test('POS customer balance uses the same split tenders and returns as the party ledger', async () => {
  const sale = {
    id: 's', customerId: 'c', invoiceNumber: '102', grandTotal: 600, items: [],
    payments: [{ paymentMethod: 'Cash', amount: 409.70 }, { paymentMethod: 'Credit', amount: 190.30 }],
    returns: [{ grandTotal: 20, refundedAmount: 20, refundMethod: 'On Account' }],
  };
  const db = { pOSSale: { async findMany({ where, select }) {
    assert.deepEqual(where, {
      companyId: 'a', customerId: { not: null }, status: { in: ['Completed', 'Returned'] },
      invoiceId: null,
    });
    assert.equal(select.returns.where.companyId, 'a');
    return [sale];
  } } };
  await assert.rejects(posCustomerCredit(db, ''), /Company context/);
  const [row] = await posCustomerCredit(db, 'a');
  assert.equal(row.charge, 190.30);
  assert.equal(row.refunded, 20);
  assert.equal(row.reference, '102');
  assert.equal(Math.round((row.charge - row.refunded) * 100),
    saleEntries([sale]).reduce((total, entry) => total + entry.debit - entry.credit, 0));
});
