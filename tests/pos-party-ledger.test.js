const test = require('node:test');
const assert = require('node:assert/strict');
require.cache[require.resolve('../prisma/client')] = {loaded:true,exports:{}};
const {saleEntries} = require('../pos/controllers/partyLedger');
const sale = {id:'s',invoiceNumber:'POS-1',grandTotal:100,paidAmount:100,changeAmount:0,
  items:[{productName:'Paper',quantity:1,lineTotal:100}],payments:[],returns:[]};
function balance(rows) {return rows.reduce((n,r)=>n+r.debit-r.credit,0);}
test('split POS invoice uses credit tender even when legacy paidAmount includes credit',()=>{
  const rows = saleEntries([{...sale,payments:[{paymentMethod:'Cash',amount:40},{paymentMethod:'On Account',amount:60}]}]);
  assert.equal(rows[0].items[0].amount,10000);
  assert.equal(rows[0].reference,'POS-1');
  assert.equal(balance(rows),6000);
});
test('cash refunds offset return and credit refunds reduce outstanding',()=>{
  const ret={id:'r',grandTotal:20,refundedAmount:20,refundMethod:'Cash'};
  assert.equal(balance(saleEntries([{...sale,returns:[ret]}])),0);
  assert.equal(balance(saleEntries([{...sale,payments:[{paymentMethod:'Credit',amount:100}],
    returns:[{...ret,refundMethod:'On Account'}]}])),8000);
});
test('cash overpayment and change leave zero due',()=>{
  assert.equal(balance(saleEntries([{...sale,payments:[{paymentMethod:'Cash',amount:150}],changeAmount:50}])),0);
});
