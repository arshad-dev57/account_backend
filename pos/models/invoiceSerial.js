'use strict';

const defaults = {prefix:'',nextNumber:1,padLength:1};
const format = s => s.prefix + String(s.nextNumber).padStart(s.padLength,'0');

function validate(input) {
  const {nextNumber,padLength} = input;
  const prefix = String(input.prefix ?? '').trim();
  if (!/^[A-Za-z0-9_-]{0,12}$/.test(prefix) || !Number.isSafeInteger(nextNumber) ||
      nextNumber < 1 || nextNumber > 999999999999 || !Number.isInteger(padLength) || padLength<1 || padLength>12)
    throw Object.assign(Error('Use up to 12 prefix characters, a positive number and 1–12 digits.'),{status:400});
  return {prefix,nextNumber,padLength};
}

// All writers, including the first sale for a company, take the same transaction lock.
// Rolling back a failed posting also rolls back its number.
async function lockSerial(tx,companyId) {
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${'pos-serial:'+companyId}, 0))`;
}

async function invoiceSerial(tx,companyId,userId,mode='preview',input={}) {
  if (!companyId || !userId) throw Error('Missing company or user');
  const key = {companyId,category:'pos_invoice_serial',name:'sales'};
  const where = {category_name_companyId:key};
  if (mode==='save') await lockSerial(tx,companyId);
  const row = await tx.setting.findUnique({where});
  const current = validate(row?.metadata || defaults);
  const serial = mode==='save'?validate(input):current;
  if (mode==='save' && serial.prefix===current.prefix && serial.nextNumber<current.nextNumber)
    throw Object.assign(Error('Number already passed. Refresh and choose the next available number.'),{status:409});
  // Old imports and changes of prefix/padding may overlap previous series.
  while (await tx.pOSSale.findUnique({
    where:{invoiceNumber_companyId:{invoiceNumber:format(serial),companyId}},select:{id:true},
  })) {
    if (mode==='save') throw Object.assign(Error('Invoice number already used. Choose a higher number.'),{status:409});
    serial.nextNumber++;
  }
  const preview = format(serial);
  if (mode!=='preview') {
    const metadata = validate({...serial,nextNumber:serial.nextNumber+(mode==='allocate'?1:0)});
    await tx.setting.upsert({where,create:{...key,metadata,createdBy:userId},update:{metadata,updatedBy:userId}});
  }
  return {...serial,preview};
}
module.exports = {invoiceSerial,lockSerial};
