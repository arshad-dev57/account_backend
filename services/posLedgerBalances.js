const { getPartyBalanceMap } = require('./legacyPartyLedgerService');
const { posCustomerCredit } = require('./posCustomerCredit');

// Old vouchers have only a party name. Never guess between namesakes or override an explicit ID.
function accountPartyId(record, kind, uniqueNameId) {
  return record.payload?.partyId || record.payload?.[`${kind}Id`] ||
    (record.party?.trim() ? uniqueNameId : null);
}

function accountAmounts(record, customer) {
  const payment = record.type.endsWith('_payment');
  const debit = customer !== payment;
  const discount = payment && !record.type.startsWith('void_')
    ? Math.round(Number(record.payload?.discount || 0) * 100) : 0;
  const amount = Math.round(Number(record.amount || 0) * 100) + discount;
  return {debit:debit ? amount : 0, credit:debit ? 0 : amount};
}

async function partyLedgerBalances(db, companyId, parties, kind) {
  const customer=kind==='customer';
  const ids = parties.map(c => c.id);
  if (!ids.length) return new Map();
  const [base, sales, accounts, names] = await Promise.all([
    getPartyBalanceMap(companyId, {[kind+'Ids']:ids, statementPrecision:true}),
    customer ? posCustomerCredit(db, companyId, ids) : [],
    db.pOSAccountSync.findMany({where:{companyId,type:{in:customer?['customer_payment','receivable']:['supplier_payment','payable']}},
      select:{party:true,type:true,amount:true,payload:true}}),
    db[kind].findMany({where:{companyId},select:{id:true,name:true}}),
  ]);
  const balances=base[kind+'Balances'];
  const totals = new Map(ids.map(id=>[id,Math.round(balances.get(id).balance*100)]));
  const unique = new Map();
  for (const {id,name} of names) {
    const key=name.toLowerCase();
    unique.set(key, unique.has(key) ? null : id);
  }
  for (const s of sales) {
    totals.set(s.customerId, totals.get(s.customerId)+Math.round(s.charge*100)-Math.round(s.refunded*100));
  }
  for (const r of accounts) {
    const id = accountPartyId(r,kind,unique.get(r.party?.toLowerCase()));
    if (!totals.has(id)) continue;
    const {debit,credit} = accountAmounts(r,customer);
    totals.set(id, totals.get(id)+debit-credit);
  }
  return new Map(ids.map(id=>{
    const signed=totals.get(id), balance=signed/100;
    return [id,{...balances.get(id),ledgerClosingCents:customer?signed:-signed,balance,
      liveBalance:(signed-Math.round(balances.get(id).legacyBalance*100))/100,
      balanceType:balance>0?'Receivable':balance<0?'Payable':'Settled',
      receivableBalance:Math.max(balance,0),payableBalance:Math.max(-balance,0)}];
  }));
}

module.exports = {customerLedgerBalances:(db,c,rows)=>partyLedgerBalances(db,c,rows,'customer'),
  supplierLedgerBalances:(db,c,rows)=>partyLedgerBalances(db,c,rows,'supplier'),accountPartyId,accountAmounts};
