const test = require('node:test');
const assert = require('node:assert/strict');
const db = {};
require.cache[require.resolve('../prisma/client')] = {loaded:true,exports:db};
const {customerLedgerBalances} = require('../services/posLedgerBalances');

test('POS list includes ledger movements, rounds per entry, and does not credit namesakes', async () => {
  const customers = [{id:'a',name:'Buyer'},{id:'b',name:'Same'},{id:'c',name:'same'}];
  const model = rows => ({findMany:async ({where})=>{
    assert.equal(where.companyId,'org');
    return rows;
  }});
  Object.assign(db,{
    customer:model(customers),legacyParty:model([{id:'legacy',customerId:'a'}]),
    legacyLedgerEntry:model([{partyId:'legacy',debit:100.004,credit:0},{partyId:'legacy',debit:0.004,credit:0}]),
    salesInvoice:model([]),salesPaymentReceived:model([]),creditNote:model([]),
    pOSSale:model([{id:'s',customerId:'a',grandTotal:100,payments:[
      {paymentMethod:'Cash',amount:60},{paymentMethod:'Credit',amount:40}],
      returns:[{grandTotal:5,refundMethod:'Credit',refundedAmount:0}]}]),
    pOSAccountSync:model([
      {type:'customer_payment',party:'BUYER',amount:25},
      {type:'receivable',party:'Buyer',amount:10,payload:{partyId:'a'}},
      {type:'customer_payment',party:'Same',amount:50},
      {type:'customer_payment',party:'Buyer',amount:5,payload:{partyId:'c'}},
    ]),
  });
  const totals=await customerLedgerBalances(db,'org',customers);
  assert.equal(totals.get('a').ledgerClosingCents,12000);
  assert.equal(totals.get('b').ledgerClosingCents,0);
  assert.equal(totals.get('c').ledgerClosingCents,-500);
});
