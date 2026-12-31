const test = require('node:test');
const assert = require('node:assert/strict');
require.cache[require.resolve('../prisma/client')] = {loaded:true,exports:{}};
const {saleEntries, statementPage} = require('../pos/controllers/partyLedger');
test('20-row ledger pages keep balances and allocations across page and search boundaries', () => {
  const rows=Array.from({length:22},(_,i)=>({id:`sale:${i}`,date:new Date(2026,0,i+1),
    label:i%2?'other':'match',debit:100,credit:0,outstanding:100}));
  rows.push({id:'payment',date:new Date(2026,1,1),saleEntryId:'sale:0',credit:60,debit:0});
  const data={kind:'customer',opening:50,rows};
  const first=statementPage(data,{page:1}),second=statementPage(data,{page:2});
  assert.equal(first.rows.length,20);
  assert.deepEqual(second.rows.map(r=>r.id),['sale:0','sale:1','sale:2']);
  assert.equal(first.rows[0].balance,450);
  assert.equal(second.rows[0].outstanding,40);
  assert.deepEqual(first.summary,second.summary);
  const searched=statementPage(data,{page:1,search:'match'});
  assert.equal(searched.rows[1].balance,350);
  assert.equal(searched.summary.closing,2190);
});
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
