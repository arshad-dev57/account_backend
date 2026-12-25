const prisma = require('../../prisma/client');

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
