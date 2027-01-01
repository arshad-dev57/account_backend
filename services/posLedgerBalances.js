const { getPartyBalanceMap } = require('./legacyPartyLedgerService');
const { posCustomerCredit } = require('./posCustomerCredit');

// Old vouchers have only a party name. Never guess between namesakes or override an explicit ID.
function accountPartyId(record, kind, uniqueNameId) {
  return record.payload?.partyId || record.payload?.[`${kind}Id`] ||
    (record.party?.trim() ? uniqueNameId : null);
}

function accountAmounts(record, customer) {
  const debit = customer !== record.type.endsWith('_payment');
  const amount = Math.round(Number(record.amount || 0) * 100);
  return {debit:debit ? amount : 0, credit:debit ? 0 : amount};
}

async function customerLedgerBalances(db, companyId, customers) {
  const ids = customers.map(c => c.id);
  if (!ids.length) return new Map();
  const [base, sales, accounts, names] = await Promise.all([
    getPartyBalanceMap(companyId, {customerIds:ids, statementPrecision:true}),
    posCustomerCredit(db, companyId, ids),
    db.pOSAccountSync.findMany({where:{companyId,type:{in:['customer_payment','receivable']}},
      select:{party:true,type:true,amount:true,payload:true}}),
    db.customer.findMany({where:{companyId},select:{id:true,name:true}}),
  ]);
  const totals = new Map(ids.map(id=>[id,Math.round(base.customerBalances.get(id).balance*100)]));
  const unique = new Map();
  for (const {id,name} of names) {
    const key=name.toLowerCase();
    unique.set(key, unique.has(key) ? null : id);
  }
  for (const s of sales) {
    totals.set(s.customerId, totals.get(s.customerId)+Math.round(s.charge*100)-Math.round(s.refunded*100));
  }
  for (const r of accounts) {
    const id = accountPartyId(r,'customer',unique.get(r.party?.toLowerCase()));
    if (!totals.has(id)) continue;
    const {debit,credit} = accountAmounts(r,true);
    totals.set(id, totals.get(id)+debit-credit);
  }
  return new Map(ids.map(id=>{
    const ledgerClosingCents=totals.get(id), balance=ledgerClosingCents/100;
    return [id,{...base.customerBalances.get(id),ledgerClosingCents,balance,
      liveBalance:(ledgerClosingCents-Math.round(base.customerBalances.get(id).legacyBalance*100))/100,
      balanceType:balance>0?'Receivable':balance<0?'Payable':'Settled',
      receivableBalance:Math.max(balance,0),payableBalance:Math.max(-balance,0)}];
  }));
}

module.exports = {customerLedgerBalances,accountPartyId,accountAmounts};
