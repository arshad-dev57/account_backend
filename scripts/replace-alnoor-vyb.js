'use strict';
require('dotenv').config({quiet:true});
const {execFileSync}=require('child_process');
const {randomUUID}=require('crypto');
const prisma=require('../prisma/client');
const file=process.argv[2];
const companyId='9e48116d-55e6-4fd5-ae9a-7fb73c124fff';
const url=new URL(process.env.DATABASE_URL);
if(!['localhost','127.0.0.1','::1'].includes(url.hostname)) throw Error('Refusing non-local database');
if(!file) throw Error('Provide extracted SQLite backup path');
const sql=q=>JSON.parse(execFileSync('sqlite3',['-readonly','-json',file,q],{maxBuffer:200*1024*1024,encoding:'utf8'})||'[]');
const cents=x=>Math.round((Number(x)||0)*100), dec=x=>(x/100).toFixed(2);
const run=async()=>{
 const parties=sql('select * from kb_names');
 const txns=sql('select * from kb_transactions order by txn_date,txn_id');
 const types=new Set([1,2,3,4,5,6,7,21,23,24,27,28,65]);
 const unknown=[...new Set(txns.map(t=>t.txn_type).filter(t=>!types.has(t)))]; if(unknown.length) throw Error('Unknown types: '+unknown.join(','));
 const lines=sql('select l.lineitem_id,l.lineitem_txn_id,l.item_id,l.quantity,l.priceperunit,l.total_amount,l.lineitem_tax_amount,l.lineitem_discount_amount,l.lineitem_unit_id,i.item_name,u.unit_name,u.unit_short_name from kb_lineitems l left join kb_items i on i.item_id=l.item_id left join kb_item_units u on u.unit_id=l.lineitem_unit_id');
 const byParty=new Map(parties.map(p=>[p.name_id,{...p,total:0}]));
 const entries=[],entryIds=new Map();
 for(const t of txns){const p=byParty.get(t.txn_name_id);if(!p) continue;const b=cents(t.txn_balance_amount),c=cents(t.txn_cash_amount),d=cents(t.txn_discount_amount);let debit=0,credit=0;
 switch(t.txn_type){case 1:debit=b+c;credit=c;break;case 2:credit=b+c;debit=c;break;case 5:case 23:debit=b;break;case 6:case 7:case 21:credit=b;break;case 3:credit=c+d;break;case 4:debit=c+d;break;default:continue;}
 p.total+=debit-credit;const id=randomUUID();entryIds.set(t.txn_id,id);entries.push({id,companyId,legacyPartyId:p.name_id,legacyTxnId:t.txn_id,date:new Date(String(t.txn_date).replace(' ','T')+'Z'),type:({1:'SALE',2:'PURCHASE',3:'PAYMENT_IN',4:'PAYMENT_OUT',5:'OPENING_RECEIVABLE',6:'OPENING_PAYABLE',7:'EXPENSE',21:'SALE_RETURN',23:'PURCHASE_RETURN'})[t.txn_type],refNo:String(t.txn_ref_number_char||''),debit:dec(debit),credit:dec(credit),runningBalance:'0',description:t.txn_description||''});}
 const mismatches=parties.filter(p=>Math.abs(cents(p.amount)-byParty.get(p.name_id).total)>5).map(p=>({id:p.name_id,name:p.full_name,expected:p.amount,actual:dec(byParty.get(p.name_id).total)}));
 if(mismatches.length) throw Error('Balance mismatches: '+JSON.stringify(mismatches));
 const old=await prisma.legacyParty.findMany({where:{companyId}});const oldMap=new Map(old.map(p=>[p.legacyPartyId,p]));
 const owner=await prisma.user.findFirst({where:{email:'alnoor.stationery@bisonsdemo.com'},select:{id:true}});if(!owner)throw Error('Al Noor owner not found');
 const company=await prisma.company.findUnique({where:{id:companyId},select:{name:true}});if(!company)throw Error('Company not found');
 const items=lines.filter(l=>entryIds.has(l.lineitem_txn_id)).map(l=>({id:randomUUID(),companyId,entryId:entryIds.get(l.lineitem_txn_id),legacyLineId:l.lineitem_id,legacyTxnId:l.lineitem_txn_id,legacyItemId:l.item_id,itemName:l.item_name||'',quantity:String(l.quantity||0),unitPrice:String(l.priceperunit||0),lineTotal:String(l.total_amount||0),tax:String(l.lineitem_tax_amount||0),discount:String(l.lineitem_discount_amount||0),legacyUnitId:l.lineitem_unit_id||null,unitName:l.unit_short_name||l.unit_name||null}));
 const refs=new Set(entries.map(e=>e.refNo).filter(Boolean));
 const sales=await prisma.pOSSale.findMany({where:{companyId},select:{id:true,invoiceNumber:true}});
 const invoices=await prisma.salesInvoice.findMany({where:{companyId},select:{id:true,invoiceNumber:true}});
 const payments=await prisma.salesPaymentReceived.findMany({where:{companyId},select:{id:true,paymentNumber:true}});
 const duplicates=[...sales.map(x=>({kind:'POS sale',...x,ref:x.invoiceNumber})),...invoices.map(x=>({kind:'sales invoice',...x,ref:x.invoiceNumber})),...payments.map(x=>({kind:'payment',...x,ref:x.paymentNumber}))].filter(x=>refs.has(String(x.ref||'')));
 const result=await prisma.$transaction(async tx=>{
  await tx.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS legacy_ledger_items_entry_fk_idx ON legacy_ledger_items(entry_id)');
  await tx.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS legacy_ledger_entries_party_fk_idx ON legacy_ledger_entries(party_id)');
  await tx.legacyLedgerItem.deleteMany({where:{companyId}});await tx.legacyLedgerEntry.deleteMany({where:{companyId}});await tx.legacyParty.deleteMany({where:{companyId}});
  const ids=new Map();let added=0;for(const p of parties){const prior=oldMap.get(p.name_id);let customerId=prior?.customerId||null,supplierId=prior?.supplierId||null;const role=prior?.role||'CUSTOMER';if(!customerId&&!supplierId&&p.name_type===1){const c=await tx.customer.create({data:{companyId,name:p.full_name||('Party '+p.name_id),phone:p.phone_number||null,customerNumber:'VY-'+companyId.slice(0,8)+'-'+p.name_id,createdBy:owner.id,notes:'Vyapar name_id '+p.name_id}});customerId=c.id;added++;}const id=randomUUID();ids.set(p.name_id,id);await tx.legacyParty.create({data:{id,companyId,legacyPartyId:p.name_id,name:p.full_name||('Party '+p.name_id),role,phone:p.phone_number||null,address:p.address||null,legacyNameType:p.name_type||1,creditLimit:p.credit_limit||null,importedBalance:dec(cents(p.amount)),customerId,supplierId}});}
  for(const e of entries)e.partyId=ids.get(e.legacyPartyId);
  for(let i=0;i<entries.length;i+=1000)await tx.legacyLedgerEntry.createMany({data:entries.slice(i,i+1000)});
  for(let i=0;i<items.length;i+=1000)await tx.legacyLedgerItem.createMany({data:items.slice(i,i+1000)});
  const sums=await tx.legacyLedgerEntry.groupBy({by:['legacyPartyId'],where:{companyId},_sum:{debit:true,credit:true}});const sumsMap=new Map(sums.map(s=>[s.legacyPartyId,cents(s._sum.debit)-cents(s._sum.credit)]));const bad=parties.filter(p=>Math.abs(cents(p.amount)-(sumsMap.get(p.name_id)||0))>5);if(bad.length)throw Error('Post-import mismatch: '+JSON.stringify(bad.map(x=>x.name_id)));
  return {added};
 },{timeout:600000,maxWait:30000});
 console.log(JSON.stringify({parties:parties.length,transactions:entries.length,items:items.length,added:result.added,mismatches:0,receivable:dec(parties.reduce((s,p)=>s+Math.max(0,cents(p.amount)),0)),payable:dec(parties.reduce((s,p)=>s+Math.max(0,-cents(p.amount)),0)),duplicates},null,2));
};run().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>prisma.$disconnect());
