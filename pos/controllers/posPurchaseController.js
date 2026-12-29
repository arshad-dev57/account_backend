'use strict';

const prisma = require('../../prisma/client');
const Invoice = require('../../warehouse/models/PurchaseInvoice');
const Payment = require('../../warehouse/models/PurchasePaymentMake');
const { fiscalYearGuard } = require('../../middleware/fiscalYearMiddleware');
const { resolveFiscalYearId } = require('../../utils/fiscalYearHelper');

const active = {isActive:true,isDeleted:false};
const cents = value => Math.round(Number(value) * 100);
const status = {notIn:['Draft','Cancelled']};
const itemInclude = {items:true,supplier:true};

function requestId(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
    throw Error('A valid request ID is required.');
  }
  return value;
}

function paymentDate(value) {
  if (!value) return new Date();
  const date = new Date(value);
  if (!Number.isFinite(+date)) throw Error('Enter a valid date.');
  return date;
}

async function fiscal(userId,date) {
  await fiscalYearGuard(userId,date);
  return resolveFiscalYearId(userId,date);
}

async function cashPayment(tx,invoice,{id,userId,date,amount,notes,fiscalYearId}) {
  if (Number(invoice.exchangeRate || 1) !== 1 || (invoice.currencyId && invoice.baseCurrencyId && invoice.currencyId !== invoice.baseCurrencyId)) {
    throw Error('Record foreign-currency payments in the ERP purchase payments screen.');
  }
  return Payment.makePayment({
    id,supplierId:invoice.supplierId,companyId:invoice.companyId,userId,createdBy:userId,
    amount,paymentMethod:'Cash',paymentDate:date,currencyId:invoice.currencyId,
    fiscalYearId,notes,
    invoicePayments:[{invoiceId:invoice.id,invoiceNumber:invoice.invoiceNumber,amountPaid:amount}],
  },tx);
}

async function createPurchase(req,res) {
  try {
    const {id:userId,companyId} = req.user;
    const body = req.body || {};
    const id = requestId(body.id);
    const date = paymentDate(body.invoiceDate);
    const fiscalYearId = await fiscal(userId,date);
    const invoice = await prisma.$transaction(async tx => {
      const existing = await tx.purchaseInvoice.findFirst({where:{id,companyId},include:itemInclude});
      if (existing) {
        if (existing.createdBy !== userId || existing.supplierId !== body.supplierId) throw Error('Purchase request ID is already in use.');
        return existing;
      }
      if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 200) throw Error('Add between 1 and 200 items.');
      const items = body.items.map(row => {
        const quantity = Number(row.quantity), price = Number(row.unitPrice);
        const discount = Number(row.discount ?? 0), rate = Number(row.taxRate ?? 0);
        if (!row.productId || !Number.isInteger(quantity) || quantity <= 0 || !Number.isFinite(price) || price < 0 ||
            !Number.isFinite(discount) || discount < 0 || discount > 100 || !Number.isFinite(rate) || rate < 0 || rate > 100) {
          throw Error('Enter a valid item, whole stock quantity, price, discount and tax.');
        }
        return {productId:row.productId,quantity,unitPrice:price,discount,taxRate:rate};
      });
      const company = await tx.company.findUnique({where:{id:companyId},select:{baseCurrencyId:true}});
      const created = await Invoice.createManual({
        id,userId,createdBy:userId,companyId,fiscalYearId,invoiceDate:date,
        supplierId:body.supplierId,items,notes:String(body.notes || '').slice(0,1000),
        supplierInvoiceNo:String(body.supplierInvoiceNo || '').slice(0,100),
        currencyId:company?.baseCurrencyId || undefined,
        locationId:body.locationId || null,
        posPurchase:true,
      },tx);
      if (body.payCash === true && cents(created.outstanding) > 0) {
        await cashPayment(tx,created,{userId,date,amount:cents(created.outstanding)/100,notes:'Paid at purchase',fiscalYearId});
        return tx.purchaseInvoice.findUnique({where:{id},include:itemInclude});
      }
      return created;
    },{isolationLevel:'Serializable',timeout:20000});
    return res.status(201).json({success:true,data:invoice});
  } catch (error) {
    return res.status(400).json({success:false,message:error.message || 'Could not save purchase invoice.'});
  }
}

async function listPurchases(req,res,next) {
  try {
    const {companyId} = req.user;
    const supplierId = String(req.query.supplierId || '');
    const where = {companyId,...active,invoiceStatus:status,...(supplierId ? {supplierId} : {}),
      ...(req.query.unpaid === 'true' ? {outstanding:{gt:0}} : {})};
    const rows = await prisma.purchaseInvoice.findMany({
      where,include:itemInclude,orderBy:[{invoiceDate:'desc'},{id:'desc'}],
      take:req.query.unpaid === 'true' ? undefined : 300,
    });
    return res.json({success:true,data:rows});
  } catch (error) { next(error); }
}

async function payPurchase(req,res) {
  try {
    const {id:userId,companyId} = req.user;
    const body = req.body || {};
    const id = requestId(body.id);
    const date = paymentDate(body.paymentDate);
    const amount = cents(body.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw Error('Enter a positive cash amount.');
    const fiscalYearId = await fiscal(userId,date);
    const result = await prisma.$transaction(async tx => {
      const existing = await tx.purchasePaymentMake.findFirst({where:{id,companyId}});
      if (existing) {
        if (existing.createdBy !== userId || existing.supplierId !== body.supplierId ||
            cents(existing.amount) !== amount) throw Error('Payment request ID is already in use.');
        return existing;
      }
      const invoice = await tx.purchaseInvoice.findFirst({
        where:{id:body.invoiceId,companyId,supplierId:body.supplierId,...active,invoiceStatus:status},
      });
      if (!invoice || amount > cents(invoice.outstanding)) throw Error('Amount exceeds the purchase invoice balance.');
      return cashPayment(tx,invoice,{id,userId,date,amount:amount/100,notes:String(body.notes || '').slice(0,1000),fiscalYearId});
    },{isolationLevel:'Serializable',timeout:20000});
    return res.status(201).json({success:true,data:result});
  } catch (error) {
    return res.status(400).json({success:false,message:error.message || 'Could not save supplier payment.'});
  }
}

async function listPurchasePayments(req,res,next) {
  try {
    const rows = await prisma.purchasePaymentMake.findMany({
      where:{companyId:req.user.companyId,status:'Completed',...active},
      orderBy:[{paymentDate:'desc'},{id:'desc'}],take:500,
    });
    return res.json({success:true,data:rows});
  } catch (error) { next(error); }
}

module.exports = {createPurchase,listPurchases,payPurchase,listPurchasePayments};
