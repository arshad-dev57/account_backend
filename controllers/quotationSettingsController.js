// controllers/quotationSettingsController.js
// Letterhead / bank / closing block for sales quotation print

const prisma = require('../prisma/client');

function settingsDelegate() {
  const delegate = prisma.quotationSetting;
  if (!delegate) {
    throw new Error(
      'Prisma model quotationSetting is missing. Run: npx prisma generate && restart the server'
    );
  }
  return delegate;
}

function scopeKeyFor(user) {
  if (user.companyId) return `company:${user.companyId}`;
  return `user:${user.id}`;
}

function defaults() {
  return {
    companyName: '',
    companyAddress: '',
    phonePrimary: '',
    phoneSecondary: '',
    phoneTertiary: '',
    faxNumber: '',
    emailPrimary: '',
    emailSecondary: '',
    website: '',
    logo: '',
    bankName: '',
    accountTitle: '',
    accountNumber: '',
    gstNumber: '',
    ntnNumber: '',
    gstNote: 'GST will be added on Actual Amount',
    openingTextDefault:
      'Good Day, Refer to your e-mail We are pleased to offer our best competitive prices of the following.',
    validityDefault: '07 Days',
    deliveryDefault: '01 Week (Ex. Works)',
    advanceDefault: '80% Advance & 20% Before Delivery',
    exclusionsDefault: 'All Civil, Electrical & Plumbing works',
    warrantyDefault: '',
    closingFor: '',
    signatoryName: '',
    signatoryTitle: '',
    signatoryCell: '',
  };
}

function serialize(row) {
  if (!row) return defaults();
  return {
    id: row.id,
    ...defaults(),
    companyName: row.companyName || '',
    companyAddress: row.companyAddress || '',
    phonePrimary: row.phonePrimary || '',
    phoneSecondary: row.phoneSecondary || '',
    phoneTertiary: row.phoneTertiary || '',
    faxNumber: row.faxNumber || '',
    emailPrimary: row.emailPrimary || '',
    emailSecondary: row.emailSecondary || '',
    website: row.website || '',
    logo: row.logo || '',
    bankName: row.bankName || '',
    accountTitle: row.accountTitle || '',
    accountNumber: row.accountNumber || '',
    gstNumber: row.gstNumber || '',
    ntnNumber: row.ntnNumber || '',
    gstNote: row.gstNote || defaults().gstNote,
    openingTextDefault: row.openingTextDefault || defaults().openingTextDefault,
    validityDefault: row.validityDefault || defaults().validityDefault,
    deliveryDefault: row.deliveryDefault || defaults().deliveryDefault,
    advanceDefault: row.advanceDefault || defaults().advanceDefault,
    exclusionsDefault: row.exclusionsDefault || defaults().exclusionsDefault,
    warrantyDefault: row.warrantyDefault || '',
    closingFor: row.closingFor || '',
    signatoryName: row.signatoryName || '',
    signatoryTitle: row.signatoryTitle || '',
    signatoryCell: row.signatoryCell || '',
    updatedAt: row.updatedAt,
  };
}

function str(body, key, fallback = '') {
  if (body[key] === undefined || body[key] === null) return fallback;
  return String(body[key]);
}

exports.getQuotationSettings = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, companyId: true },
    });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    const row = await settingsDelegate().findUnique({
      where: { scopeKey: scopeKeyFor(user) },
    });
    res.status(200).json({ success: true, data: serialize(row) });
  } catch (error) {
    console.error('Error getting quotation settings:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message,
    });
  }
};

exports.updateQuotationSettings = async (req, res) => {
  try {
    const body = req.body || {};
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, companyId: true },
    });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const scopeKey = scopeKeyFor(user);
    const existing = await settingsDelegate().findUnique({ where: { scopeKey } });
    const base = existing || {};

    const payload = {
      companyId: user.companyId || null,
      userId: user.id,
      companyName: str(body, 'companyName', base.companyName || ''),
      companyAddress: str(body, 'companyAddress', base.companyAddress || ''),
      phonePrimary: str(body, 'phonePrimary', base.phonePrimary || ''),
      phoneSecondary: str(body, 'phoneSecondary', base.phoneSecondary || ''),
      phoneTertiary: str(body, 'phoneTertiary', base.phoneTertiary || ''),
      faxNumber: str(body, 'faxNumber', base.faxNumber || ''),
      emailPrimary: str(body, 'emailPrimary', base.emailPrimary || ''),
      emailSecondary: str(body, 'emailSecondary', base.emailSecondary || ''),
      website: str(body, 'website', base.website || ''),
      logo: str(body, 'logo', base.logo || ''),
      bankName: str(body, 'bankName', base.bankName || ''),
      accountTitle: str(body, 'accountTitle', base.accountTitle || ''),
      accountNumber: str(body, 'accountNumber', base.accountNumber || ''),
      gstNumber: str(body, 'gstNumber', base.gstNumber || ''),
      ntnNumber: str(body, 'ntnNumber', base.ntnNumber || ''),
      gstNote: str(body, 'gstNote', base.gstNote || defaults().gstNote),
      openingTextDefault: str(
        body,
        'openingTextDefault',
        base.openingTextDefault || defaults().openingTextDefault
      ),
      validityDefault: str(
        body,
        'validityDefault',
        base.validityDefault || defaults().validityDefault
      ),
      deliveryDefault: str(
        body,
        'deliveryDefault',
        base.deliveryDefault || defaults().deliveryDefault
      ),
      advanceDefault: str(
        body,
        'advanceDefault',
        base.advanceDefault || defaults().advanceDefault
      ),
      exclusionsDefault: str(
        body,
        'exclusionsDefault',
        base.exclusionsDefault || defaults().exclusionsDefault
      ),
      warrantyDefault: str(body, 'warrantyDefault', base.warrantyDefault || ''),
      closingFor: str(body, 'closingFor', base.closingFor || ''),
      signatoryName: str(body, 'signatoryName', base.signatoryName || ''),
      signatoryTitle: str(body, 'signatoryTitle', base.signatoryTitle || ''),
      signatoryCell: str(body, 'signatoryCell', base.signatoryCell || ''),
    };

    const row = await settingsDelegate().upsert({
      where: { scopeKey },
      create: { scopeKey, ...payload },
      update: payload,
    });

    res.status(200).json({
      success: true,
      message: 'Quotation settings saved successfully',
      data: serialize(row),
    });
  } catch (error) {
    console.error('Error updating quotation settings:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message,
    });
  }
};
