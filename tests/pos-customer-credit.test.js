const test = require('node:test');
const assert = require('node:assert/strict');
const { posCustomerCredit } = require('../services/posCustomerCredit');

test('POS credit uses credit tenders only and excludes cancelled and held sales', async () => {
  const db = {pOSSale:{async findMany({where,select}) {
    assert.equal(where.companyId,'a');
    assert.deepEqual(where.status.in,['Completed','Returned']);
    assert.deepEqual(where.customerId,{not:null});
    assert.equal(select.returns.where.companyId,'a');
    assert.deepEqual(where.payments.some,select.payments.where);
    const methods = select.payments.where.paymentMethod.in;
    assert.ok(methods.includes('Credit'));
    for (const method of ['Card','Cash','Store Credit','Credit Card']) assert.ok(!methods.includes(method));
    return [{id:'s', invoiceNumber:'102', customerId:'c', grandTotal:600,
      payments:[{amount:110.1},{amount:80.2}], returns:[{refundedAmount:20}]}];
  }}};
  await assert.rejects(posCustomerCredit(db, ''), /Company context/);
  const [row] = await posCustomerCredit(db,'a');
  assert.equal(row.charge,190.30);
  assert.equal(row.refunded,20);
  assert.equal(row.reference,'102');
});
