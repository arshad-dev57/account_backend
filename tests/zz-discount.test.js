const test = require('node:test');
const assert = require('node:assert/strict');
const db = {};
require.cache[require.resolve('/Users/glplanet/Documents/bisonstechs_erp_backend/prisma/client')] = {loaded:true,exports:db};
const {syncAccounts} = require('/Users/glplanet/Documents/bisonstechs_erp_backend/pos/controllers/posAccountsSyncController');

function makeTx(postings) {
  const accounts = {
    cash: {id:'cash',name:'Cash in Hand',code:'1001',type:'Asset',isActive:true},
    bank: {id:'bank',name:'Bank',code:'1110',type:'Asset',isActive:true},
    ar: {id:'ar',name:'Accounts Receivable',code:'1200',type:'Asset',isActive:true},
    disc: {id:'disc',name:'Sales discount',code:'5001',type:'Expense',isActive:true},
  };
  return {
    $queryRaw: async () => [],
    pOSAccountSync: {
      findUnique: async () => null,
      create: async ({data}) => data,
    },
    customer: {findFirst: async () => ({id:'c1'})},
    supplier: {findFirst: async () => ({id:'s1'})},
    journalEntry: {
      findFirst: async () => null,
      create: async ({data}) => { postings.push(data); return {id:'je1',entryNumber:data.entryNumber}; },
    },
    chartOfAccount: {
      findMany: async () => [accounts.cash],
      findFirst: async ({where}) => {
        if (where.type === 'Expense') return accounts.disc;
        if (where.name?.contains === 'Receivable' || where.code === '1100') return accounts.ar;
        if (where.code === '1001' || where.name?.equals === 'Cash in Hand') return accounts.cash;
        return accounts.bank;
      },
      findUnique: async ({where}) => Object.values(accounts).find(a => a.id === where.id) || accounts.cash,
      create: async ({data}) => ({...data,id:'new'}),
      update: async () => ({}),
    },
    bankAccount: {findFirst: async () => ({id:'ba1',chartOfAccountId:'bank',chartOfAccount:accounts.bank})},
  };
}

test('customer_payment with discount posts cash + discount debit, AR credit total', async () => {
  const postings = [];
  const tx = makeTx(postings);
  db.$transaction = fn => fn(tx);
  db.chartOfAccount = tx.chartOfAccount;
  db.bankAccount = tx.bankAccount;
  const req = {user:{companyId:'co',id:'u',role:'admin'},
    body:{records:[{type:'customer_payment',clientId:'p1',amount:1100,discount:40,
      partyId:'c1',party:'Ahmed',method:'Cash',debit:1100}]}};
  const res = {json(payload){this.payload=payload;return this;},status(){return this;}};
  await syncAccounts(req,res);
  const result = res.payload.data.results[0];
  assert.equal(result.status,'success',JSON.stringify(res.payload.data.results));
  const je = postings[0];
  const lines = je.lines.create.map(l=>[l.accountId,l.debit,l.credit]);
  assert.deepEqual(lines,[['cash',1100,0],['disc',40,0],['ar',0,1140]]);
});
