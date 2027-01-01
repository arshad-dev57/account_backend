const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');

// Opt in with a disposable, schema-initialized local Postgres database.
const url = process.env.ESTIMATE_TEST_DATABASE_URL;
test('estimate snapshots units and custom lines; concurrent conversion posts exactly one invoice', {skip: !url}, async t => {
  assert.ok(['localhost', '127.0.0.1'].includes(new URL(url).hostname));
  process.env.DATABASE_URL = process.env.DIRECT_URL = url;
  const db = require('../prisma/client');
  const router = require('../pos/routes/estimateRoutes');
  const company = await db.company.create({data:{name:'Estimate fixture '+randomUUID()}});
  const companyId = company.id;
  const user = await db.user.create({data:{companyId,firstName:'Test',lastName:'Cashier',
    email:randomUUID()+'@example.invalid',password:'unused',role:'admin'}});
  const customer = await db.customer.create({data:{companyId,createdBy:user.id,name:'Buyer',customerNumber:randomUUID()}});
  const product = await db.product.create({data:{companyId,createdBy:user.id,name:'Paper',sku:randomUUID(),
    sellingPrice:10,costPrice:0,stockUnitName:'Pcs',salesUnitName:'Pcs',trackInventory:false}});
  const pack = await db.productUnit.create({data:{companyId,productId:product.id,unitName:'Pack',conversionFactor:12}});
  const app = express();
  app.use(express.json(),(req,res,next)=>{req.user={id:user.id,companyId}; next();});
  const prefs = require('../pos/controllers/posReceiptSettingsController').documentPreferences;
  app.all('/settings',(req,res,next)=>{req.user.role='admin';return prefs(req,res,next);});
  for (const [path,kind] of [['/sales-orders','salesOrder'],['/delivery-notes','deliveryNote']]) {
    app.use(path,(req,res,next)=>{req.documentKind=kind;next();},router);
  }
  app.use(router);
  const server = await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await db.$disconnect();});
  const post = async(path,body)=>(await fetch('http://127.0.0.1:'+server.address().port+path,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
  })).json();
  const body = {requestId:randomUUID(),customerId:customer.id,date:'2027-01-01',validUntil:'2027-01-31',
    shipping:5,items:[{productId:product.id,productUnitId:pack.id,quantity:2,unitPrice:120,discountPct:10},
      {isCustom:true,name:'Binding',notes:'Blue cover',quantity:1,unitPrice:20}]};
  const saved=await post('/',body);
  assert.equal(saved.success,true,saved.message);
  assert.equal(saved.data.document.total,241);
  assert.equal((await post('/',body)).data.id,saved.data.id);
  const path='/'+saved.data.id+'/convert';
  const payment={paymentMethod:'Credit'};
  assert.match((await post(path,payment)).message,/shift/i);
  assert.equal(await db.pOSSale.count({where:{companyId}}),0);
  const terminal=await db.pOSTerminal.create({data:{companyId,createdBy:user.id,name:'Register',code:'T'}});
  await db.pOSShift.create({data:{companyId,terminalId:terminal.id,cashierId:user.id,openingCash:0}});
  const converted=await Promise.all([post(path,payment),post(path,payment)]);
  for(const r of converted) assert.equal(r.success,true,r.message);
  assert.equal(converted[0].data.invoiceNumber,converted[1].data.invoiceNumber);
  const sales=await db.pOSSale.findMany({where:{companyId},include:{items:true,payments:true}});
  assert.equal(sales.length,1);
  const [sale]=sales, item=sale.items.find(i=>i.productId===product.id);
  assert.equal(sale.grandTotal,241);
  assert.equal(sale.paidAmount,0);
  assert.equal(sale.payments[0].amount,241);
  assert.equal(item.productUnitId,pack.id);
  assert.equal(item.conversionFactor,12);
  assert.equal(sale.items.find(i=>!i.productId).notes,'Blue cover');
  const orderBody={...body,requestId:randomUUID(),packaging:15,adjustment:-2};
  const order=await post('/sales-orders',orderBody);
  assert.equal(order.success,true,order.message);
  assert.equal(order.data.document.total,254);
  assert.match(order.data.number,/^SO-/);
  assert.equal((await post('/sales-orders',orderBody)).data.id,order.data.id);
  const transport={transportName:'Metro',rider:'Ali',location:'North depot'};
  const delivery=await post('/delivery-notes',{...body,requestId:randomUUID(),transport,terms:'Inspect on receipt'});
  assert.equal(delivery.success,true,delivery.message);
  assert.deepEqual(delivery.data.document.transport,transport);
  assert.equal(delivery.data.document.terms,'Inspect on receipt');
  assert.match(delivery.data.number,/^DN-/);
  const get=async path=>(await fetch('http://127.0.0.1:'+server.address().port+path)).json();
  for(const [path,id] of [['/',saved.data.id],['/sales-orders',order.data.id],['/delivery-notes',delivery.data.id]]) {
    assert.deepEqual((await get(path)).data.rows.map(r=>r.id),[id]);
  }
  assert.equal((await get('/sales-orders/'+delivery.data.id)).success,false);
  assert.equal((await post('/delivery-notes/'+delivery.data.id+'/convert',payment)).success,false);
  const orderInvoices=await Promise.all([0,1].map(()=>post('/sales-orders/'+order.data.id+'/convert',payment)));
  assert.equal(orderInvoices[0].success,true,orderInvoices[0].message);
  assert.equal(orderInvoices[1].data.invoiceNumber,orderInvoices[0].data.invoiceNumber);
  assert.equal(await db.pOSSale.count({where:{companyId}}),2);
  process.env.ENCRYPTION_KEY='fixture-key';
  const settings={enableWhatsApp:true,invoicePrefix:'SHOP',invoiceNext:42,invoicePad:5,
    restaurantToken:{nextNumber:3,prefix:'TK'},saleEntryMode:'full',backupScheduled:true};
  const put=async body=>(await fetch('http://127.0.0.1:'+server.address().port+'/settings',{
    method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
  })).json();
  const update=await put({settings:{...settings,oauthClientSecret:'fixture-secret'}});
  assert.equal(update.success,true,update.message);
  assert.equal(update.data.hasOauthClientSecret,true);
  assert.equal(update.data.oauthClientSecret,undefined);
  assert.equal((await put({field:'salesPrintLayout',value:'grid'})).success,true);
  assert.equal((await put({field:'allowNegativeStock',value:true})).success,true);
  const snapshot=(await get('/settings')).data;
  for(const [key,value] of Object.entries(settings)) assert.deepEqual(snapshot[key],value);
  assert.equal(snapshot.hasOauthClientSecret,true);
  assert.equal(snapshot.oauthClientSecret,undefined);
  assert.equal(snapshot.driveCredential,undefined);
  assert.equal(snapshot.salesPrintLayout,'grid');
  assert.equal(snapshot.allowNegativeStock,true);
  assert.equal(snapshot.receiptTemplate.showLogo,true);
  assert.equal((await db.setting.findFirst({where:{companyId,category:'pos_invoice_serial'}})).metadata.nextNumber,42);
  assert.ok(snapshot.restaurantTokenRevision);
  assert.equal((await put({settings:{invoiceNext:-1,invoicePrefix:'bad'}})).success,false);
  assert.equal((await get('/settings')).data.invoicePrefix,'SHOP');
});
