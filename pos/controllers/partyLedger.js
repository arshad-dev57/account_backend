'use strict';
const prisma = require('../../prisma/client');
const { createHash } = require('node:crypto');
const { buildMergedPartyLedger } = require('../../services/legacyPartyLedgerService');
const { accountPartyId, accountAmounts } = require('../../services/posLedgerBalances');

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

async function statement(companyId, kind, id) {
  const customer = kind === 'customer';
  const model = customer ? prisma.customer : prisma.supplier;
  const party = await model.findFirst({where:{companyId,id},select:{id:true,name:true,phone:true,email:true}});
  if (!party) return null;
  const [company, rows, matches, accounts] = await Promise.all([
    prisma.company.findUnique({where:{id:companyId},select:{name:true,baseCurrency:{select:{code:true}}}}),
    customer ? prisma.pOSSale.findMany({
      where:{companyId,customerId:id,invoiceId:null,status:{in:['Completed','Returned']}},
      orderBy:[{createdAt:'asc'},{id:'asc'}],
      include:{payments:true,returns:{where:{companyId}},items:true},
    }).then(saleEntries) : [],
    model.count({where:{companyId,name:{equals:party.name,mode:'insensitive'}}}),
    prisma.pOSAccountSync.findMany({where:{companyId,type:{in:customer ? ['customer_payment','receivable'] : ['supplier_payment','payable']},
      OR:[{payload:{path:['partyId'],equals:id}},{payload:{path:[kind+'Id'],equals:id}},
        {party:{equals:party.name,mode:'insensitive'}}]},orderBy:[{date:'asc'},{id:'asc'}]}),
  ]);
  for (const r of accounts) {
    if (accountPartyId(r,kind,matches === 1 ? id : null) !== id) continue;
    const payment = r.type.endsWith('_payment');
    rows.push({id:'account:'+r.clientId,date:r.date,reference:r.voucher || r.clientId,
      label:payment ? (customer?'Payment received':'Payment made')+' · '+r.method : r.particular || r.type,
      ...accountAmounts(r,customer), deletePaymentSource:customer && payment ? 'pos' : undefined,
      saleEntryId: customer && payment ? r.payload?.saleEntryId : undefined});
  }
  rows.sort((a,b)=>new Date(a.date)-new Date(b.date));
  return {kind,party,company:company.name,currency:company.baseCurrency?.code || 'PKR',opening:0,rows};
}

// Compute balances and allocations before filtering or slicing: payments on a
// different page still settle their invoice. Return chronological rows per page.
function statementPage(data, {page, search, from, until}) {
  const sign = data.kind === 'customer' ? 1 : -1;
  let balance = data.opening, opening = balance, debit = 0, credit = 0;
  const allocated = new Map(), matches = [];
  const needle = String(search || '').trim().toLowerCase();
  for (const r of data.rows) {
    if (r.saleEntryId) allocated.set(r.saleEntryId,(allocated.get(r.saleEntryId)||0)+r.credit);
  }
  for (const r of data.rows) {
    balance += sign*(r.debit-r.credit);
    const time = +new Date(r.date);
    if (from && time < Date.parse(from)) { opening = balance; continue; }
    if (until && time >= Date.parse(until)) continue;
    debit += r.debit; credit += r.credit;
    if (needle && ![r.type,r.label,r.reference,...(r.items||[]).map(i=>i.name)].join(' ').toLowerCase().includes(needle)) continue;
    matches.push({...r,balance,...(r.outstanding == null ? {} : {
      outstanding:Math.max(0,r.outstanding-(allocated.get(r.id)||0)),
    })});
  }
  const total = matches.length, pages = Math.max(1,Math.ceil(total/20));
  page = Math.min(Number(page),pages);
  const end = total-(page-1)*20;
  return {...data,rows:matches.slice(Math.max(0,end-20),end),
    summary:{opening,debit,credit,closing:opening+sign*(debit-credit)},
    pagination:{page,pages,total,limit:20,hasNext:page<pages}};
}

async function getLedger(req,res,next) {
  const {kind,id} = req.params;
  if (!req.user?.companyId || !['customer','supplier'].includes(kind)) return res.status(400).json({success:false,message:'Invalid party'});
  try {
    if (req.query.page !== undefined && (!Number.isSafeInteger(Number(req.query.page)) || Number(req.query.page)<1 ||
        [req.query.from,req.query.until].some(v=>v && !Number.isFinite(Date.parse(v))))) {
      return res.status(400).json({success:false,message:'Invalid ledger page or period'});
    }
    const data = await statement(req.user.companyId,kind,id);
    if (!data) return res.status(404).json({success:false,message:'Party not found. Sync the party first.'});
    // The mobile POS ledger must include imported historical Vyapar/legacy rows.
    // Keep the response shape used by the Flutter client (amounts are minor units).
    const deferLegacyItems = req.query.page !== undefined && !String(req.query.search || '').trim();
    const merged = await buildMergedPartyLedger({
      companyId: req.user.companyId,
      customerId: kind === 'customer' ? id : null,
      supplierId: kind === 'supplier' ? id : null,
      includeItems: true,
      includeLegacyItems: !deferLegacyItems,
    });
    if (merged) {
      const dues = merged.legacyParty ? await prisma.$queryRaw`SELECT id, snapshot_due_cents AS due
        FROM legacy_ledger_entries WHERE company_id = ${req.user.companyId}
        AND party_id = ${merged.legacyParty.id} AND snapshot_due_cents IS NOT NULL` : [];
      const dueById = new Map(dues.map(row => [row.id, row.due]));
      const historical = merged.lines.map((r) => ({
        id: r.id,
        date: r.date,
        label: r.description || r.type,
        type: r.type,
        deletePaymentSource:kind==='customer' && r.type==='PAYMENT_IN' ? (r.source==='legacy'?'imported':'erp') : undefined,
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
    if (req.query.page !== undefined) {
      const result=statementPage(data,req.query);
      if (deferLegacyItems && merged?.legacyParty && result.rows.length) {
        const byId=new Map(result.rows.map(r=>[r.id,r]));
        const items=await prisma.legacyLedgerItem.findMany({
          where:{companyId:req.user.companyId,entryId:{in:[...byId.keys()]}},orderBy:{legacyLineId:'asc'},
        });
        for (const i of items) byId.get(i.entryId).items.push({
          name:i.itemName,qty:Number(i.quantity),unit:i.unitName || '',amount:cents(i.lineTotal),rate:cents(i.unitPrice),
        });
      }
      return res.json({success:true,data:result});
    }
    const version = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    res.json({success:true,data:req.query.version === version ? {unchanged:true,version} : {...data,version}});
  } catch (err) { next(err); }
}
module.exports = { getLedger, saleEntries, statement, statementPage };
