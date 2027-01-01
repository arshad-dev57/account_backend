const prisma = require('../../prisma/client');
const crypto = require('node:crypto');
const {updateInventorySettings} = require('../../warehouse/services/inventorySettingsService');

const {invoiceSerial,lockSerial} = require('../models/invoiceSerial');
const serialFields = ['invoicePrefix','invoiceNext','invoicePad'];
const serialSettings = serial => ({
  invoicePrefix:serial.prefix, invoiceNext:serial.nextNumber, invoicePad:serial.padLength,
});

function encryptBackupCredential(companyId, secret) {
  const keyMaterial = process.env.ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!keyMaterial) throw Object.assign(Error('Backup credential storage is not configured.'), {status:503});
  const key = crypto.scryptSync(keyMaterial, 'pos-drive:' + companyId, 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return {version:1, iv:iv.toString('base64'), tag:cipher.getAuthTag().toString('base64'), ciphertext:encrypted.toString('base64')};
}

const layouts=['classic_sale','sales_tax','procurement','confirmation','grid'];
const textSetting = value => typeof value === 'string' && value.length <= 500;
const boolSetting = value => typeof value === 'boolean';
const integerSetting = max => value => Number.isInteger(value) && value >= 1 && value <= max;
const {defaultRule, validRule} = require('../models/loyaltyRule');
const mobileSettings = {
  loyaltyRule: validRule,
  oauthClientSecret: value => typeof value === 'string' && value.length > 0 && value.length <= 4096,
  enableWhatsApp: boolSetting,
  autoPrintOnSale: boolSetting,
  enableBarcodeScanner: boolSetting,
  enablePaymentTerminal: boolSetting,
  enableAutoSync: boolSetting,
  loyaltyEnabled: boolSetting,
  postSalePrintFlow: value => ['token','receipt'].includes(value),
  saleEntryMode: value => ['mobile','full'].includes(value),
  invoicePrefix: textSetting, invoiceNext: integerSetting(999999999999), invoicePad: integerSetting(12),
  reportPaperSize: value => ['A4','A5'].includes(value),
  paymentReceiptMessage: value => typeof value === 'string' && value.length <= 1000,
  backupScheduled: value => typeof value === 'boolean',
  backupTime1: textSetting, backupTime2: textSetting, backupTime3: textSetting, oauthClientId: textSetting,
  restaurantToken: value => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value).every(v => ['boolean','number','string'].includes(typeof v)) &&
    JSON.stringify(value).length < 16000,
};
exports.documentPreferences=async(req,res,next)=>{
  const companyId=req.user?.companyId;
  if(!companyId) return res.status(400).json({success:false,message:'Select a company.'});
  const names=['salesPrintLayout','reportFields','estimateLayout','paymentReminder',...Object.keys(mobileSettings).filter(k => k !== 'oauthClientSecret')];
  const key=name=>({companyId,category:'pos_documents',name});
  try {
    if(req.method==='PUT'){
      if(!canEdit(req.user)) return res.status(403).json({success:false,message:'Manager or administrator required.'});
      if(req.body?.settings){
        const entries=Object.entries(req.body.settings);
        if(!entries.length || entries.some(([k,v])=>!Object.hasOwn(mobileSettings,k) || !mobileSettings[k](v))) {
          return res.status(400).json({success:false,message:'Invalid POS setting.'});
        }
        const data={};
        await prisma.$transaction(async tx=>{
          if(entries.some(([name])=>serialFields.includes(name))){
            await lockSerial(tx,companyId);
            const current=await invoiceSerial(tx,companyId,req.user.id);
            const input=req.body.settings;
            const saved=await invoiceSerial(tx,companyId,req.user.id,'save',{
              prefix:input.invoicePrefix ?? current.prefix,
              nextNumber:input.invoiceNext ?? current.nextNumber,
              padLength:input.invoicePad ?? current.padLength,
            });
            Object.assign(data,serialSettings(saved));
          }
          for(const [name,value] of entries){
            if(serialFields.includes(name)) continue;
            if (name === 'oauthClientSecret') {
              const credential = key('driveCredential');
              const record = {metadata:encryptBackupCredential(companyId,value),updatedBy:req.user.id};
              await tx.setting.upsert({where:{category_name_companyId:credential},create:{...credential,...record,createdBy:req.user.id},update:record});
              data.hasOauthClientSecret = true;
              continue;
            }
            const record={metadata:{value},updatedBy:req.user.id};
            const row=await tx.setting.upsert({where:{category_name_companyId:key(name)},create:{...key(name),...record,createdBy:req.user.id},update:record});
            data[name]=row.metadata.value;
            if(name==='restaurantToken') data[name+'Revision']=row.updatedAt.toISOString();
          }
        });
        return res.json({success:true,data});
      }
      const {field,value}=req.body || {};
      if (field === 'showLoyalty' && typeof value === 'boolean') {
        const receiptKey = settingWhere(req.user);
        const metadata = await prisma.$transaction(async tx => {
          const where = {category_name_companyId:receiptKey};
          const current = await tx.setting.findUnique({where});
          const metadata = {...(current?.metadata ?? {}), showLoyalty:value};
          await tx.setting.upsert({where, create:{...receiptKey,metadata,createdBy:req.user.id},update:{metadata,updatedBy:req.user.id}});
          return metadata;
        }, {isolationLevel:'Serializable'});
        return res.json({success:true,data:{showLoyalty:value,receiptTemplate:mergeTemplate(metadata)}});
      }
      if(field==='allowNegativeStock' && typeof value==='boolean'){
        const saved=await updateInventorySettings(companyId,{allowNegativeStock:value});
        return res.json({success:true,data:{[field]:saved.allowNegativeStock}});
      }
      const obj=value && typeof value==='object' && !Array.isArray(value);
      const valid=field==='salesPrintLayout' ? layouts.includes(value) :
        field==='reportFields' ? obj && Object.entries(value).every(([k,v])=>['contact','transport','description','amountWords'].includes(k) && typeof v==='boolean') :
        field==='estimateLayout' && obj && ['classic','editorial','letterhead','minimal','ledger','studio'].includes(value.design) && JSON.stringify(value).length<3_000_000 ||
        field==='paymentReminder' && obj && Object.entries(value).every(([k,v])=>['bankName','accountNo','accountHolder','easypaisa','extraNote'].includes(k) && typeof v==='string' && v.length<=500);
      if(!valid) return res.status(400).json({success:false,message:'Invalid report setting or logo too large.'});
      const record={metadata:{value},updatedBy:req.user.id};
      const saved=await prisma.setting.upsert({where:{category_name_companyId:key(field)},create:{...key(field),...record,createdBy:req.user.id},update:record});
      return res.json({success:true,data:{[field]:saved.metadata.value}});
    }
    const [rows,stock,receipt,serial,credential]=await Promise.all([
      prisma.setting.findMany({where:{companyId,category:'pos_documents',name:{in:names}},select:{name:true,metadata:true,updatedAt:true}}),
      prisma.companyInventorySetting.findUnique({where:{companyId},select:{allowNegativeStock:true}}),
      findSetting(req.user),
      invoiceSerial(prisma,companyId,req.user.id),
      prisma.setting.findUnique({where:{category_name_companyId:key('driveCredential')},select:{id:true}}),
    ]);
    const revisions = Object.fromEntries(rows.filter(r=>r.name==='restaurantToken').map(r=>[r.name+'Revision',r.updatedAt.toISOString()]));
    return res.json({success:true,data:{loyaltyRule:defaultRule,hasOauthClientSecret:!!credential,receiptTemplate:mergeTemplate(receipt?.metadata),...revisions,allowNegativeStock:stock?.allowNegativeStock ?? false,...Object.fromEntries(rows.map(r=>[r.name,r.metadata.value])),...serialSettings(serial)}});
  } catch(e){if(e.statusCode || e.status)return res.status(e.statusCode || e.status).json({success:false,message:e.message});return next(e);}
};

const CATEGORY = 'pos_receipt';
const NAME = 'template';

const DEFAULTS = {
  storeName: '',
  storeAddress: '',
  phone: '',
  email: '',
  website: '',
  storeLogo: '',
  taxId: '',
  showLogo: true,
  showAddress: true,
  showPhone: true,
  showEmail: true,
  showWebsite: true,
  showTaxId: true,
  showBarcode: true,
  showSku: true,
  showLoyalty: true,
  showCashier: true,
  showTerminal: true,
  receiptHeader: 'TAX INVOICE / SALES RECEIPT',
  receiptFooter: 'Thank you for shopping with us! Please visit again.',
  receiptReturnPolicy:
    'Returns accepted within 7 days with this original receipt. Opened, used or clearance items are non-refundable. Please inspect goods before leaving the store.',
  receiptNotes:
    'This is a computer-generated receipt and is valid without a signature. Please retain this copy for warranty, returns and accounting records.',
  copyLabel: 'ORIGINAL CUSTOMER COPY',
  servedByPrefix: 'You were served by',
  poweredBy: 'Powered by BisonTechs POS',
  thermalPaperWidthMm: 80
};

function canEdit(user) {
  return ['admin', 'manager', 'owner', 'superadmin'].includes(
    String(user?.role || '').toLowerCase()
  );
}

function settingWhere(user) {
  if (user.companyId) {
    return { category: CATEGORY, name: NAME, companyId: user.companyId };
  }
  return { category: CATEGORY, name: NAME, createdBy: user.id, companyId: null };
}

function mergeTemplate(metadata) {
  const src = metadata && typeof metadata === 'object' ? metadata : {};
  const width = Number(src.thermalPaperWidthMm) === 58 ? 58 : 80;
  return {
    ...DEFAULTS,
    ...src,
    thermalPaperWidthMm: width,
    showLogo: src.showLogo !== false,
    showAddress: src.showAddress !== false,
    showPhone: src.showPhone !== false,
    showEmail: src.showEmail !== false,
    showWebsite: src.showWebsite !== false,
    showTaxId: src.showTaxId !== false,
    showBarcode: src.showBarcode !== false,
    showSku: src.showSku !== false,
    showLoyalty: src.showLoyalty !== false,
    showCashier: src.showCashier !== false,
    showTerminal: src.showTerminal !== false
  };
}

async function findSetting(user) {
  return prisma.setting.findFirst({ where: settingWhere(user) });
}

exports.getReceiptSettings = async (req, res) => {
  try {
    const row = await findSetting(req.user);
    res.json({
      success: true,
      data: mergeTemplate(row?.metadata)
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateReceiptSettings = async (req, res) => {
  try {
    if (!canEdit(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Only admins can edit the POS receipt template'
      });
    }

    const next = mergeTemplate(req.body || {});
    const existing = await findSetting(req.user);

    let row;
    if (existing) {
      row = await prisma.setting.update({
        where: { id: existing.id },
        data: {
          metadata: next,
          updatedBy: req.user.id,
          isActive: true
        }
      });
    } else {
      row = await prisma.setting.create({
        data: {
          category: CATEGORY,
          name: NAME,
          metadata: next,
          isDefault: true,
          displayOrder: 0,
          isActive: true,
          createdBy: req.user.id,
          updatedBy: req.user.id,
          companyId: req.user.companyId || null
        }
      });
    }

    res.json({
      success: true,
      message: 'Receipt template saved',
      data: mergeTemplate(row.metadata)
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Store the bill format separately so template edits cannot reset it.
function printKey(companyId) {
  return { category: 'pos_print', name: 'sale_format', companyId };
}

exports.getPrintSettings = async (req, res) => {
  const companyId = req.user?.companyId;
  if (!companyId) return res.status(400).json({ success: false, message: 'Select a company first' });
  try {
    const [row, charges, codes] = await Promise.all(['sale_format', 'additional_charges', 'item_codes'].map(name =>
      prisma.setting.findUnique({
        where: { category_name_companyId: { ...printKey(companyId), name } },
        select: { metadata: true },
      })
    ));
    // Unit data is optional on older installations. Preserve their cached units on read failure.
    let itemUnits;
    try {
      const units = await prisma.unitOfMeasure.findMany({
        where: { companyId, isActive: true }, orderBy: { name: 'asc' },
        select: {
          id: true, code: true, name: true,
          conversionsFrom: {
            where: { companyId, isActive: true },
            select: { toUomId: true, conversionFactor: true },
          },
        },
      });
      const codes = new Map(units.map(u => [u.id, u.code]));
      itemUnits = units.map(u => ({
        code: u.code, name: u.name,
        factors: Object.fromEntries(u.conversionsFrom
          .filter(c => codes.has(c.toUomId) && c.conversionFactor > 0)
          .map(c => [codes.get(c.toUomId), c.conversionFactor])),
      }));
    } catch (err) {
      console.error('[pos.itemUnits]', err.code || 'Unit lookup failed');
    }
    // Unconfigured companies keep their existing device preference.
    return res.json({ success: true, data: { itemUnits, salePrintMode: row?.metadata?.salePrintMode ?? null, additionalCharges: charges?.metadata ?? {}, itemCodesEnabled: codes?.metadata?.itemCodesEnabled === true } });
  } catch (err) {
    console.error('[pos.printSettings.get]', err);
    return res.status(500).json({ success: false, message: 'Could not load print settings' });
  }
};

exports.updatePrintSettings = async (req, res) => {
  const companyId = req.user?.companyId;
  if (!companyId) return res.status(400).json({ success: false, message: 'Select a company first' });
  if (!canEdit(req.user)) {
    return res.status(403).json({ success: false, message: 'An administrator or manager must change the print format' });
  }
  const mode = req.body?.salePrintMode;
  if (!['receipt', 'report'].includes(mode)) {
    return res.status(400).json({ success: false, message: 'Choose receipt or report' });
  }
  const key = printKey(companyId);
  const values = { metadata: { salePrintMode: mode }, updatedBy: req.user.id };
  try {
    const row = await prisma.setting.upsert({
      where: { category_name_companyId: key },
      create: { ...key, ...values, createdBy: req.user.id },
      update: values,
      select: { metadata: true },
    });
    return res.json({ success: true, data: row.metadata });
  } catch (err) {
    console.error('[pos.printSettings.put]', err);
    return res.status(500).json({ success: false, message: 'Could not save print settings' });
  }
};

exports.updateCharges = async (req, res) => {
  const companyId = req.user?.companyId;
  if (!companyId) return res.status(400).json({ success: false, message: 'Select a company first' });
  if (!canEdit(req.user)) {
    return res.status(403).json({ success: false, message: 'An administrator or manager must change charges' });
  }
  const { shipping, packaging, adjustment } = req.body || {};
  if (![shipping, packaging, adjustment].every(value => typeof value === 'boolean')) {
    return res.status(400).json({ success: false, message: 'Each charge must be enabled or disabled' });
  }
  const key = { ...printKey(companyId), name: 'additional_charges' };
  const values = { metadata: { shipping, packaging, adjustment }, updatedBy: req.user.id };
  try {
    const row = await prisma.setting.upsert({
      where: { category_name_companyId: key },
      create: { ...key, ...values, createdBy: req.user.id },
      update: values,
      select: { metadata: true },
    });
    return res.json({ success: true, data: row.metadata });
  } catch (err) {
    console.error('[pos.charges]', err);
    return res.status(500).json({ success: false, message: 'Could not save charges' });
  }
};

exports.updateItemCodes = async (req, res) => {
  const companyId = req.user?.companyId;
  if (!companyId) return res.status(400).json({ success: false, message: 'Select a company first' });
  if (!canEdit(req.user)) return res.status(403).json({ success: false, message: 'An administrator or manager must change item scanning' });
  const enabled = req.body?.itemCodesEnabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ success: false, message: 'Choose enabled or disabled' });
  const key = { ...printKey(companyId), name: 'item_codes' };
  const values = { metadata: { itemCodesEnabled: enabled }, updatedBy: req.user.id };
  try {
    const row = await prisma.setting.upsert({
      where: { category_name_companyId: key },
      create: { ...key, ...values, createdBy: req.user.id },
      update: values,
      select: { metadata: true },
    });
    return res.json({ success: true, data: row.metadata });
  } catch {
    return res.status(500).json({ success: false, message: 'Could not save item scanning' });
  }
};
