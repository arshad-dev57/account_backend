const test = require('node:test');
const assert = require('node:assert/strict');
const updatedAt = new Date('2025-01-01T00:00:00Z');
const rows = [
  {companyId:'a', id:'tea', name:'Tea', updatedAt, sellingPrice:12, syncId:'local-1', isActive:true},
  {companyId:'a', id:'archived', name:'Archived', updatedAt, sellingPrice:4, isActive:false},
  {companyId:'a', id:'deleted', name:'Deleted', updatedAt, isActive:false},
  {companyId:'b', id:'other', name:'Other', updatedAt},
];
const empty = {findMany:async()=>[]};
const writes = [];
require.cache[require.resolve('../prisma/client')] = {loaded:true,exports:{
  $queryRaw:async()=>[{ok:1}],
  category:empty, customer:empty, supplier:{
    ...empty,
    findFirst:async ({where})=>where.companyId === 'a' && where.id === 'supplier-a'
      ? {id:'supplier-a',name:'Stationery Vendor'} : null,
  },
  location:empty,
  pOSBinEntry:{ findUnique:async()=>null },
  posMasterSyncChange:{
    findMany:async ({where})=>where.entityId.in.includes('deleted') ? [{entityId:'deleted',isDeleted:true}] : [],
    create:async ({data})=>data,
  },
  product:{
    findMany:async ({where})=>rows.filter(r=>
      r.companyId === where.companyId &&
      (!where.id || where.id.in.includes(r.id)) &&
      (!where.syncId || where.syncId.in.includes(r.syncId)) &&
      (!where.sku || where.sku.in.includes(r.sku)) &&
      (!where.updatedAt?.gte || r.updatedAt >= where.updatedAt.gte)),
    findFirst:async()=>null,
    update:async ({where,data})=>{
      const row = rows.find(row=>row.id === where.id);
      if (where.updatedAt) assert.equal(+where.updatedAt,+row.updatedAt);
      writes.push({where,data});
      Object.assign(row,data,{updatedAt:new Date(+row.updatedAt + 1000)});
      return row;
    },
  },
}};
const {versions,records} = require('../pos/sync/catalogVersions');
const {ingestMasterData} = require('../pos/sync/masterDataIngestService');

test('legacy cursor receives only versions, then skips older data',async()=>{
  const first = await versions('a','old');
  assert.deepEqual(first.changes.products,[['tea',+updatedAt,'local-1',true,false],['archived',+updatedAt,null,false,false],['deleted',+updatedAt,null,false,true]]);
  const next = await versions('a',first.nextCursor);
  assert.deepEqual(next.changes.products,[]);
});

test('inactive products retain their catalog details without a deletion marker',async()=>{
  const [product] = await records('a','products',['archived']);
  assert.equal(product.isActive,false);
  assert.equal(product.isDeleted,false);
  assert.equal(product.name,'Archived');
  assert.equal(product.sellingPrice,4);
  const [deleted] = await records('a','products',['deleted']);
  assert.equal(deleted.isDeleted,true);
});

test('batch is company scoped and limited',async()=>{
  const result = await records('a','products',['tea','other']);
  assert.deepEqual(result.map(r=>[r.id,r.sellingPrice]),[['tea',12]]);
  await assert.rejects(records('a','products',Array(201).fill('tea')));
  await assert.rejects(records('a','user',['other']));
});

test('status uploads deactivate and only reactivate the observed inactive version',async()=>{
  const upload = product => ingestMasterData({companyId:'a',userId:'operator',
    records:{products:[{id:'tea',syncId:'local-1',name:'Tea',...product}]}});
  assert.equal((await upload({isActive:false})).summary.failed,0);
  const [inactive] = await records('a','products',['tea']);
  assert.equal(inactive.isActive,false);
  assert.equal((await upload({isActive:true})).summary.failed,1);
  assert.equal((await upload({isActive:true,reactivateFrom:updatedAt.toISOString()})).summary.failed,1);
  assert.equal((await upload({isActive:true,reactivateFrom:inactive.updatedAt})).summary.failed,0);
  assert.equal((await records('a','products',['tea']))[0].isActive,true);
  assert.equal(writes.length,2);
});


test('item catalog sync persists the selected supplier and supports clearing it', async()=>{
  const upload = supplierId => ingestMasterData({companyId:'a',userId:'operator',
    records:{products:[{id:'tea',syncId:'local-1',name:'Tea',supplierId}]}});
  assert.equal((await upload('supplier-a')).summary.failed,0);
  const [linked] = await records('a','products',['tea']);
  assert.equal(linked.supplierId,'supplier-a');
  assert.equal(linked.supplierName,'Stationery Vendor');
  assert.equal((await upload('another-company-supplier')).summary.failed,1);
  assert.equal((await upload(null)).summary.failed,0);
  assert.equal((await records('a','products',['tea']))[0].supplierId,null);
});
