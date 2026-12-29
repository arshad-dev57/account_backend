'use strict';
const prisma = require('../../prisma/client');
const { createHash } = require('node:crypto');
const { getOpeningReceivableAmount } = require('../../services/customerReceivableService');
const { buildMergedPartyLedger } = require('../../services/legacyPartyLedgerService');

const cents = n => Math.round((Number(n) || 0) * 100);
const credit = method => /^(credit|on account|credit to account)$/i.test(String(method).trim());

// Amounts stay in minor units until presentation. Debit increases receivables,
// credit increases payables. Points and store credit are separate wallets.
function saleEntries(sales) {
  const rows = [];
  for (const sale of sales) {
    const total = cents(sale.grandTotal);
    const ref = sale.invoiceNumber || sale.id;
    const base = { date: sale.createdAt, reference: ref };
    rows.push({ ...base, id: 'sale:'+sale.id, label: 'POS invoice', debit: total, credit: 0,
      items: sale.items.map(i => ({ name: i.productName, qty: i.quantity, unit: i.unitName, amount: cents(i.lineTotal) })) });
    const onAccount = sale.payments.filter(p => credit(p.paymentMethod)).reduce((n,p)=>n+cents(p.amount),0);
    const paid = Math.max(0, Math.min(total, onAccount ? total-onAccount :
      sale.payments.length ? sale.payments.reduce((n,p)=>n+cents(p.amount),0)-cents(sale.changeAmount)
        : cents(sale.paidAmount)-cents(sale.changeAmount)));
    const methods = [...new Set(sale.payments.filter(p=>!credit(p.paymentMethod)).map(p=>p.paymentMethod))];
    rows[rows.length - 1].total = total;
    rows[rows.length - 1].outstanding = Math.max(0, total - paid - sale.returns.reduce((sum, ret) =>
      sum + cents(ret.grandTotal) - (credit(ret.refundMethod) ? 0 : cents(ret.refundedAmount)), 0));
    if (paid) rows.push({ ...base, id:'receipt:'+sale.id, label:['Receipt', ...methods].join(' · '), debit:0, credit:paid });
    for (const ret of sale.returns) {
      const r = {date:ret.createdAt, reference:ret.returnNumber+' / '+ref};
      rows.push({...r,id:'return:'+ret.id,label:'Sales return',debit:0,credit:cents(ret.grandTotal)});
      if (!credit(ret.refundMethod) && ret.refundedAmount > 0) {
        rows.push({...r,id:'refund:'+ret.id,label:'Refund · '+ret.refundMethod,debit:cents(ret.refundedAmount),credit:0});
      }
    }
  }
  return rows;
}

async function purchases(companyId, supplierId) {
  const filter = {companyId,supplierId};
  const active = {...filter,isDeleted:false,isActive:true};
  const valid = {not:'Cancelled'};
  const [invoices, payments, returns, notes] = await Promise.all([
    prisma.purchaseInvoice.findMany({where:{...active,invoiceStatus:{notIn:['Draft','Cancelled']}}}),
    prisma.purchasePaymentMake.findMany({where:{...active,status:valid}}),
    prisma.purchaseReturn.findMany({where:{...active,status:valid}}),
    prisma.purchaseCreditNote.findMany({where:{...active,status:valid}}),
  ]);
  const base = r => cents(r.baseAmount ?? (r.foreignAmount ?? r.grandTotal ?? r.amount) * (r.exchangeRate || 1));
  return [
    ...invoices.map(r=>({id:'bill:'+r.id,date:r.invoiceDate,reference:r.invoiceNumber,label:'Purchase invoice',debit:0,credit:base(r)})),
    ...payments.map(r=>({id:'paid:'+r.id,date:r.paymentDate,reference:r.paymentNumber,label:'Supplier payment',debit:base(r),credit:0})),
    ...returns.map(r=>({id:'return:'+r.id,date:r.returnDate,reference:r.returnNumber,label:'Purchase return',debit:base(r),credit:0})),
    ...notes.map(r=>({id:'note:'+r.id,date:r.creditDate,reference:r.creditNumber,label:'Credit note',debit:cents(r.amount),credit:0})),
  ];
}

async function statement(companyId, kind, id) {
  const customer = kind === 'customer';
  const model = customer ? prisma.customer : prisma.supplier;
  const party = await model.findFirst({where:{companyId,id},select:{id:true,name:true,phone:true,email:true}});
  if (!party) return null;
  const [company, opening, rows, matches, accounts] = await Promise.all([
    prisma.company.findUnique({where:{id:companyId},select:{name:true,baseCurrency:{select:{code:true}}}}),
    customer ? getOpeningReceivableAmount(companyId,id) : 0,
    customer ? prisma.pOSSale.findMany({
      where:{companyId,customerId:id,status:{in:['Completed','Returned']}},
      orderBy:[{createdAt:'asc'},{id:'asc'}],
      include:{payments:true,returns:{where:{companyId}},items:true},
    }).then(saleEntries) : purchases(companyId,id),
    model.count({where:{companyId,name:{equals:party.name,mode:'insensitive'}}}),
    prisma.pOSAccountSync.findMany({where:{companyId,type:{in:customer ? ['customer_payment','receivable'] : ['supplier_payment','payable']},
      OR:[{payload:{path:['partyId'],equals:id}},{payload:{path:[kind+'Id'],equals:id}},
        {party:{equals:party.name,mode:'insensitive'}}]},orderBy:[{date:'asc'},{id:'asc'}]}),
  ]);
  for (const r of accounts) {
    const key = r.payload?.partyId || r.payload?.[kind+'Id'];
    if (key ? key !== id : matches !== 1 || !party.name.trim()) continue;
    const payment = r.type.endsWith('_payment');
    const debit = customer !== payment;
    const amount = cents(r.amount);
    rows.push({id:'account:'+r.clientId,date:r.date,reference:r.voucher || r.clientId,
      label:payment ? (customer?'Payment received':'Payment made')+' · '+r.method : r.particular || r.type,
      debit:debit?amount:0,credit:debit?0:amount, saleEntryId: customer && payment ? r.payload?.saleEntryId : undefined});
  }
  rows.sort((a,b)=>new Date(a.date)-new Date(b.date));
  return {kind,party,company:company.name,currency:company.baseCurrency?.code || 'PKR',opening:cents(opening),rows};
}

async function getLedger(req,res,next) {
  const {kind,id} = req.params;
  if (!req.user?.companyId || !['customer','supplier'].includes(kind)) return res.status(400).json({success:false,message:'Invalid party'});
  try {
    const data = await statement(req.user.companyId,kind,id);
    if (!data) return res.status(404).json({success:false,message:'Party not found. Sync the party first.'});
    // The mobile POS ledger must include imported historical Vyapar/legacy rows.
    // Keep the response shape used by the Flutter client (amounts are minor units).
    const merged = await buildMergedPartyLedger({
      companyId: req.user.companyId,
      customerId: kind === 'customer' ? id : null,
      supplierId: kind === 'supplier' ? id : null,
      includeItems: true,
    });
    if (merged?.legacyParty) {
      const dues = await prisma.$queryRaw`SELECT id, snapshot_due_cents AS due
        FROM legacy_ledger_entries WHERE company_id = ${req.user.companyId}
        AND party_id = ${merged.legacyParty.id} AND snapshot_due_cents IS NOT NULL`;
      const dueById = new Map(dues.map(row => [row.id, row.due]));
      const historical = merged.lines.filter((r) => r.source === 'legacy').map((r) => ({
        id: r.id,
        date: r.date,
        label: r.description || r.type,
        type: r.type,
        reference: r.refNo || r.documentNumber || '',
        debit: cents(r.debit),
        credit: cents(r.credit),
        outstanding: dueById.get(r.id),
        total: r.type === 'SALE' ? cents(r.debit) : undefined,
        items: (r.items || []).map((i) => ({
          name: i.itemName, qty: i.quantity, unit: i.unitName || '', amount: cents(i.lineTotal), rate: cents(i.unitPrice),
        })),
      }));
      data.rows = [...data.rows, ...historical].sort((a, b) => new Date(a.date) - new Date(b.date));
    }
    const version = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    res.json({success:true,data:req.query.version === version ? {unchanged:true,version} : {...data,version}});
  } catch (err) { next(err); }
}
module.exports = { getLedger, saleEntries, statement };
