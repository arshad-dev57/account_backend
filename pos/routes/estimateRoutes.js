'use strict';
const router = require('express').Router();
const { randomUUID } = require('crypto');
const db = require('../../prisma/client');
const Sale = require('../models/POSSale');
const { invoiceAmounts } = require('../models/invoiceAmounts');
const { recordSaleTax } = require('../controllers/posSaleController');

const productFields = {id:true, name:true, sku:true, sellingPrice:true, taxRate:true,description:true,
  salesUnitName:true, stockUnitName:true, salesConversionFactor:true, allowFractionalQty:true,
  productUnits:{where:{allowSale:true,isActive:true},orderBy:{sortOrder:'asc'},
    select:{id:true,unitName:true,conversionFactor:true,isDefaultSale:true,sellingPrice:true}}};
const customerFields = {id:true, name:true, phone:true, email:true, address:true, taxId:true};
const businessFields = {name:true, logo:true, address:true, phone:true, email:true,
  taxRegistrationNumber:true, baseCurrency:{select:{code:true}}};
function fail(message, status = 400) { throw Object.assign(Error(message), {status}); }
function amount(n, max = 1e10, precision = 2) {
  if (!Number.isFinite(n) || n < 0 || n > max || Number(n.toFixed(precision)) !== n) fail('Invalid quantity, rate or amount.');
  return n;
}
const money = n => Math.round(n * 100) / 100;
const wrap = handler => async (req,res) => {
  try {
    req.documentKind ??= 'estimate';
    if (!req.user?.companyId || !req.user.id) fail('Select a company first.',403);
    res.json({success:true,data:await handler(req,req.user.companyId)});
  } catch (e) {
    res.status(e.status || e.statusCode || 400).json({success:false,message:e.code ? 'Could not complete the estimate request. Please retry.' : e.message});
  }
};
const number = row => ({salesOrder:'SO-', deliveryNote:'DN-'}[row.kind] || 'EST-') + String(row.serial).padStart(6,'0');
const statusOf=row=>row.saleId ? 'closed' : 'open';
function view(row) { return {id:row.id, number:number(row), createdAt:row.createdAt, document:row.document, status:statusOf(row),invoiceNumber:row.invoiceNumber,saleId:row.saleId}; }
router.get('/config',wrap(async (req,companyId) => {
  const [company,profile]=await Promise.all([
    db.company.findUnique({where:{id:companyId},select:{baseCurrency:{select:{code:true}}}}),
    db.companyTaxProfile.findUnique({where:{companyId}})
  ]);
  return {currency:company.baseCurrency?.code||'PKR',taxEnabled:!!profile?.taxEnabled,inclusive:profile?.pricingModel==='inclusive'};
}));
router.get('/catalog', wrap(async (req, companyId) => {
  const q = String(req.query.q || '').slice(0,100);
  const contains = {contains:q,mode:'insensitive'};
  if (req.query.kind === 'customers') return db.customer.findMany({where:{companyId,isActive:true,isDeleted:false,
    OR:[{name:contains},{phone:contains}]},select:customerFields,orderBy:{name:'asc'},take:40});
  return db.product.findMany({where:{companyId,isActive:true,showInPos:true,OR:[{name:contains},{sku:contains}]},
    select:productFields,orderBy:{name:'asc'},take:40});
}));
router.get('/', wrap(async (req,companyId) => {
  const before = Number(req.query.before || 0);
  if (!Number.isSafeInteger(before) || before < 0) fail('Invalid page.');
  const status=req.query.status ?? 'all';
  if(!['all','open','closed'].includes(status)) fail('Choose All, Open or Closed.');
  const rows = await db.pOSEstimate.findMany({where:{companyId,kind:req.documentKind,...(status==='all'?{}:{saleId:status==='open'?null:{not:null}}),...(before ? {serial:{lt:before}} : {})},orderBy:{serial:'desc'},take:31});
  return {rows:rows.slice(0,30).map(row => ({id:row.id,number:number(row),customer:row.document.customer.name,total:row.document.total,
    currency:row.document.currency,date:row.document.date,status:statusOf(row),invoiceNumber:row.invoiceNumber,saleId:row.saleId})), next:rows.length>30 ? rows[29].serial : null};
}));
router.get('/:id', wrap(async (req,companyId) => {
  const row = await db.pOSEstimate.findFirst({where:{companyId,kind:req.documentKind,id:req.params.id}});
  if (!row) fail('Document not found.',404);
  return view(row);
}));
async function buildDocument(req, companyId, b) {
  for (const value of [b.date,b.validUntil]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || new Date(value).toISOString().slice(0,10)!==value) fail('Choose valid dates.');
  }
  if (b.validUntil < b.date) fail('Validity ends before the estimate date.');
  if (!Array.isArray(b.items) || !b.items.length || b.items.length>300) fail('Choose between 1 and 300 items.');
  const [customer, business, products, profile] = await Promise.all([
    db.customer.findFirst({where:{companyId,id:String(b.customerId||''),isDeleted:false,isActive:true},select:customerFields}),
    db.company.findUnique({where:{id:companyId},select:businessFields}),
    db.product.findMany({where:{companyId,isActive:true,showInPos:true,id:{in:b.items.filter(i=>!i.isCustom).map(i=>String(i.productId))}},select:productFields}),
    db.companyTaxProfile.findUnique({where:{companyId}})
  ]);
  if (!customer) fail('Select an active customer.');
  let subtotal=0, taxTotal=0;
  const inclusive = profile?.pricingModel === 'inclusive';
  const items = b.items.map(i => {
    const custom=i.isCustom===true && !i.productId;
    const p = custom ? {id:null,name:String(i.name||'').trim().slice(0,200),sku:'CUSTOM',
      stockUnitName:'Pcs',salesConversionFactor:1,allowFractionalQty:true,taxRate:0,productUnits:[]}
      : products.find(p=>p.id===i.productId);
    if (!p) fail('An item is no longer available.');
    if (!p.name) fail('Enter a name for the custom item.');
    const unit=i.productUnitId ? p.productUnits.find(u=>u.id===i.productUnitId) : p.productUnits.find(u=>u.isDefaultSale);
    if (i.productUnitId && !unit) fail('Selected sale unit is no longer available.');
    const quantity = amount(i.quantity,1e7,3), unitPrice = amount(i.unitPrice), discountPct=amount(i.discountPct||0,100,10);
    if (!quantity) fail('Quantity must be positive.');
    const taxRate = profile?.taxEnabled ? amount(i.taxRate ?? p.taxRate,100,4) : 0;
    const net = quantity * unitPrice * (1-discountPct/100);
    // Match checkout rounding: discount and tax are rounded per invoice line.
    const gross=Number((quantity*unitPrice).toFixed(2));
    const taxable=gross-Number((gross*discountPct/100).toFixed(2));
    const tax = Number((inclusive ? taxable-taxable/(1+taxRate/100) : taxable*taxRate/100).toFixed(2));
    subtotal += net;
    taxTotal += tax;
    return {productId:p.id,isCustom:custom,productName:p.name,sku:p.sku,unitName:unit?.unitName||p.salesUnitName||p.stockUnitName,
      productUnitId:unit?.id||null,stockUnitName:p.stockUnitName,conversionFactor:unit?.conversionFactor||p.salesConversionFactor,allowFractionalQty:p.allowFractionalQty,
      notes:String(i.notes??p.description??'').slice(0,1000),
      count:amount(i.count ?? 0,1e8,0),quantity,unitPrice,discountPct,taxRate,pricingModel:inclusive?'inclusive':'exclusive',lineTotal:Number((taxable+(inclusive?0:tax)).toFixed(2))};
  });
  subtotal=money(subtotal); taxTotal=money(taxTotal);
  const discountTotal=amount(b.discountTotal||0), shipping=amount(b.shipping||0);
  const packaging=amount(b.packaging ?? 0);
  const adjustment=b.adjustment ?? 0;
  amount(Math.abs(adjustment));
  if(typeof adjustment!=='number') fail('Invalid adjustment.');
  const total=money(subtotal-discountTotal+(inclusive?0:taxTotal)+shipping+packaging+adjustment);
  if (total<=0 || discountTotal>subtotal || total>1e12) fail('Check the invoice total and discount.');
  const document={customer,business,billingName:String(b.billingName??customer.name).trim().slice(0,200)||customer.name,
    billingNumber:String(b.billingNumber??customer.phone??'').trim().slice(0,60),currency:business.baseCurrency?.code||'PKR',date:b.date,validUntil:b.validUntil,
    reference:String(b.reference||'').slice(0,200),notes:String(b.notes||'').slice(0,4000),terms:String(b.terms||'').slice(0,4000),
    ...(req.documentKind === 'deliveryNote' ? {transport:Object.fromEntries(
      ['transportName','rider','location'].map(k=>[k,String(b.transport?.[k] || '').trim().slice(0,500)])
    )} : {}),
    items,subtotal,discountTotal,shipping,packaging,adjustment,taxTotal,inclusive,total};
  return document;
}

router.post('/', wrap(async (req,companyId) => {
  const b = req.body;
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(b.requestId || '')) fail('Missing request ID.');
  const where = {companyId_requestId:{companyId,requestId:b.requestId}};
  const existing = await db.pOSEstimate.findUnique({where});
  if (existing && existing.kind !== req.documentKind) fail('Request ID already in use.',409);
  if (existing) return view(existing);
  const document = await buildDocument(req, companyId, b);
  const saved = await db.pOSEstimate.upsert({where,update:{},create:{kind:req.documentKind,companyId,createdBy:req.user.id,requestId:b.requestId,document}});
  if (saved.kind !== req.documentKind) fail('Request ID already in use.',409);
  return view(saved);
}));

router.put('/:id', wrap(async (req,companyId) => {
  const row = await db.pOSEstimate.findFirst({where:{id:req.params.id,companyId,kind:req.documentKind}});
  if (!row) fail('Document not found.',404);
  if (row.saleId) fail('Converted documents cannot be edited.',409);
  const document = await buildDocument(req, companyId, req.body);
  return view(await db.pOSEstimate.update({where:{id:row.id},data:{document}}));
}));
router.post('/:id/convert', wrap(async (req,companyId) => {
  if (req.documentKind === 'deliveryNote') fail('Only orders and estimates can be converted.',400);
  const result = await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM pos_estimates WHERE id = ${req.params.id} AND "companyId" = ${companyId} FOR UPDATE`;
    const row=await tx.pOSEstimate.findFirst({where:{id:req.params.id,companyId,kind:req.documentKind}});
    if (!row) fail('Document not found.',404);
    if (row.saleId) return {row};
    const d=row.document, userId=req.user.id;
    const shift=await tx.pOSShift.findFirst({where:{companyId,cashierId:userId,status:'Open'}});
    if (!shift) fail('Open your POS shift to create an invoice.');
    if (!await tx.customer.findFirst({where:{id:d.customer.id,companyId,isActive:true,isDeleted:false},select:{id:true}})) fail('Customer is inactive.');
    const method=req.body.paymentMethod;
    if (!['Cash','Card','Credit'].includes(method)) fail('Select the payment method.');
    const payments=[{paymentMethod:method,amount:d.total}];
    const additionalCharges={shipping:d.shipping,packaging:d.packaging??0,adjustment:d.adjustment??0};
    invoiceAmounts({base:d.subtotal-d.discountTotal+(d.inclusive?0:d.taxTotal),payments,additionalCharges});
    const {sale}=await Sale.completeSale({id:randomUUID(),companyId,createdBy:userId,shiftId:shift.id,terminalId:shift.terminalId,
      customerId:d.customer.id,customerName:d.customer.name,customerEmail:d.customer.email,customerPhone:d.customer.phone,
      items:d.items,payments,additionalCharges,discountTotal:d.discountTotal,taxTotal:d.taxTotal,
      notes:[number(row),d.reference,d.notes,d.terms].filter(Boolean).join('\n'),
      invoiceDetails:{[row.kind==='salesOrder'?'salesOrderNumber':'estimateNumber']:number(row),referenceNo:d.reference,billingName:d.billingName??d.customer.name,billingNumber:d.billingNumber??d.customer.phone}},tx);
    if (sale.grandTotal!==d.total || sale.taxTotal!==d.taxTotal || sale.items.length!==d.items.length) {
      fail('Sale amounts no longer match the estimate. No invoice was posted.',409);
    }
    const updated=await tx.pOSEstimate.update({where:{id:row.id},data:{saleId:sale.id,invoiceNumber:sale.invoiceNumber}});
    return {row:updated,sale};
  }, {timeout:60000});
  if (result.sale) recordSaleTax({sale:result.sale,items:result.row.document.items,customerId:result.row.document.customer.id,companyId});
  return view(result.row);
}));
module.exports=router;
