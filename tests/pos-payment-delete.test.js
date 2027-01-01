const test = require('node:test');
const assert = require('node:assert/strict');
const db = {};
require.cache[require.resolve('../prisma/client')] = {loaded:true,exports:db};
const {deleteCustomerPayment} = require('../pos/controllers/posAccountsSyncController');

test('removal is scoped to the customer and reverses a posted receipt only once',async()=>{
  let payment={id:'p',type:'customer_payment',payload:{partyId:'buyer'},journalEntryId:'j'};
  const postings=[];
  const tx={
    $queryRaw:async()=>[],
    pOSAccountSync:{findUnique:async({where})=>{
      assert.deepEqual(where.companyId_clientId,{companyId:'co',clientId:'receipt'});
      return payment;
    },update:async({data})=>Object.assign(payment,data)},
    journalEntry:{findFirst:async({where})=>{
      assert.deepEqual(where,{id:'j',companyId:'co',reference:'POS-ACC:receipt',status:'Posted'});
      return {lines:[{accountId:'cash',debit:120,credit:0},{accountId:'ar',debit:0,credit:120}]
        .map(l=>({...l,accountName:l.accountId,accountCode:l.accountId}))};
    },create:async({data})=>{postings.push(data);return {lines:data.lines.create};}},
    chartOfAccount:{findUnique:async()=>({type:'Asset',currentBalance:120}),update:async()=>({})},
    pOSAuditLog:{create:async()=>({})},
  };
  db.$transaction=fn=>fn(tx);
  async function remove(customerId,role) {
    let status=200;
    await deleteCustomerPayment({user:{companyId:'co',id:'user',role},params:{customerId,source:'pos',id:'receipt'}},
      {status(n){status=n;return this;},json(){return this;}});
    return status;
  }
  assert.equal(await remove('buyer','cashier'),403);
  assert.equal(await remove('other','admin'),409);
  assert.equal(await remove('buyer','admin'),200);
  assert.equal(await remove('buyer','admin'),409);
  assert.equal(postings.length,1);
  assert.deepEqual(postings[0].lines.create.map(l=>[l.accountId,l.debit,l.credit]),[['cash',0,120],['ar',120,0]]);
});
