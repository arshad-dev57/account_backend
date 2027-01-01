const test = require('node:test');
const assert = require('node:assert/strict');
const db = {};
require.cache[require.resolve('../prisma/client')] = {loaded:true,exports:db};
const handler = require('../pos/controllers/recentSalePrices');

test('five newest rates span POS, ERP and imported sales without mixing units or companies', async()=>{
  const date=n=>new Date(Date.UTC(2026,0,n));
  db.product={findFirst:async({where})=>{
    assert.deepEqual(where,{id:'p',companyId:'c'});return {productId:'CSV-42'};
  }};
  db.pOSSaleItem={findMany:async({where})=>{
    assert.equal(where.posSale.companyId,'c');
    return [7,3,1].map(n=>({unitPrice:n,unitName:'Pack',posSale:{createdAt:date(n),invoiceNumber:`P${n}`}}));
  }};
  db.salesInvoiceItem={findMany:async({where})=>{
    assert.equal(where.invoice.posSaleId,null);
    return [5,2].map(n=>({unitPrice:n,invoice:{invoiceDate:date(n),invoiceNumber:`E${n}`}}));
  }};
  db.legacyLedgerItem={findMany:async({where})=>{
    assert.deepEqual(where,{companyId:'c',legacyItemId:42,entry:{companyId:'c',type:'SALE'}});
    return [6,4].map(n=>({unitPrice:n,unitName:'Pcs',entry:{date:date(n),legacyTxnId:n}}));
  }};
  let rows;
  await handler({user:{companyId:'c'},params:{id:'p'}},{json:r=>{rows=r.data;}},e=>{throw e;});
  assert.deepEqual(rows.map(r=>[r.price,r.unit]),[[7,'Pack'],[6,'Pcs'],[5,null],[4,'Pcs'],[3,'Pack']]);
});
