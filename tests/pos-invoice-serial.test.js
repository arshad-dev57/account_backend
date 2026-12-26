const test = require('node:test');
const assert = require('node:assert/strict');
const {invoiceSerial,lockSerial} = require('../pos/models/invoiceSerial');
function store() {
  const settings = new Map();
  return {
    $queryRaw: async ()=>[],
    setting: {
      findUnique: async ({where})=>settings.get(where.category_name_companyId.companyId),
      upsert: async ({create})=>settings.set(create.companyId,create),
    },
    pOSSale: {findUnique:async({where})=>where.invoiceNumber_companyId.invoiceNumber==='2'?{id:'existing'}:null},
  };
}
test('Number previews do not consume numbers and allocation skips existing invoices',async()=>{
  const tx=store();
  assert.equal((await invoiceSerial(tx,'a','staff')).preview,'1');
  await lockSerial(tx,'a');
  assert.equal((await invoiceSerial(tx,'a','staff','allocate')).preview,'1');
  assert.equal((await invoiceSerial(tx,'a','staff','allocate')).preview,'3');
  assert.equal((await invoiceSerial(tx,'b','staff')).preview,'1');
});
test('Serial customization validates ranges, rejects collisions and prevents rewinding',async()=>{
  const tx=store();
  const save=values=>invoiceSerial(tx,'a','admin','save',{prefix:'',nextNumber:1,padLength:1,...values});
  await assert.rejects(save({nextNumber:2}),/already used/);
  await assert.rejects(save({padLength:0}),/positive/);
  await assert.rejects(save({nextNumber:1.5}),/positive/);
  assert.equal((await save({prefix:'INV-',nextNumber:30,padLength:4})).preview,'INV-0030');
  await assert.rejects(save({prefix:'INV-',nextNumber:12}),/already passed/);
});
