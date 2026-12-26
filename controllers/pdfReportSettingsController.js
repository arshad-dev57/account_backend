// controllers/pdfReportSettingsController.js
// Dedicated PDF report branding — NOT stored in profile / businessDetails

const prisma = require('../prisma/client');

function pdfSettingsDelegate() {
  const delegate = prisma.pdfReportSetting;
  if (!delegate) {
    throw new Error(
      'Prisma model pdfReportSetting is missing. Run: npx prisma generate && restart the server'
    );
  }
  return delegate;
}

function cloudinaryConfigured() {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
  );
}

/** Upload a multer memory file to Cloudinary, or store as a data URL when Cloudinary is not configured. */
async function resolveUploadedAsset(file, folder) {
  if (!file) return null;

  // Legacy CloudinaryStorage path (URL string already on disk/cloud)
  if (file.path && String(file.path).startsWith('http')) {
    return String(file.path);
  }

  if (cloudinaryConfigured() && file.buffer) {
    const { cloudinary } = require('../config/cloudinary');
    const dataUri = `data:${file.mimetype || 'image/png'};base64,${file.buffer.toString('base64')}`;
    const uploaded = await cloudinary.uploader.upload(dataUri, {
      folder: folder || 'pdf-report-settings',
      resource_type: 'image',
    });
    return uploaded.secure_url || uploaded.url;
  }

  // Local / no Cloudinary: persist as data URL so logo still works in PDF preview + print
  if (file.buffer) {
    const mime = file.mimetype || 'image/png';
    return `data:${mime};base64,${file.buffer.toString('base64')}`;
  }

  return null;
}

function parseBool(value, fallback = true) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.toLowerCase().trim();
    if (v === 'true' || v === '1') return true;
    if (v === 'false' || v === '0') return false;
  }
  return fallback;
}

function scopeKeyFor(user, purchase = false) {
  const tenantKey = user.companyId ? `company:${user.companyId}` : `user:${user.id}`;
  return purchase ? `purchase:${tenantKey}` : tenantKey;
}

function normalizePurchaseLayout(value, fallback = 'purchase') {
  const layouts = ['purchase', 'procurement', 'confirmation', 'grid'];
  return layouts.includes(value) ? value : layouts.includes(fallback) ? fallback : 'purchase';
}

function serializePurchase(row) {
  const { fbrEnabled, fbrTestingNumber, layout, ...settings } = serialize(row);
  return {
    ...settings,
    layout: normalizePurchaseLayout(layout),
    footerText: row?.footerText ?? settings.footerText
  };
}

const LOGIN_ASSET_MAX_CHARS = 8_000;

/** Strip huge base64 logos/signatures so login JSON stays small (avoids browser "Failed to fetch"). */
function slimPdfSettingsForLogin(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  const slim = { ...settings };
  const logo = String(slim.logo || '');
  const signature = String(slim.signature || '');
  slim.hasLogo = Boolean(logo);
  slim.hasSignature = Boolean(signature);
  if (logo.length > LOGIN_ASSET_MAX_CHARS) slim.logo = '';
  if (signature.length > LOGIN_ASSET_MAX_CHARS) slim.signature = '';
  return slim;
}

/** Used by login / other controllers to embed PDF settings in auth payloads. */
async function getPdfReportSettingsForUserId(userId, { forLogin = false } = {}) {
  const user = await prisma.user.findUnique({
    where: { id: String(userId) },
    select: { id: true, companyId: true }
  });
  if (!user) {
    const empty = serialize(null);
    return forLogin ? slimPdfSettingsForLogin(empty) : empty;
  }

  const row = await pdfSettingsDelegate().findUnique({
    where: { scopeKey: scopeKeyFor(user) }
  });
  const settings = serialize(row);
  return forLogin ? slimPdfSettingsForLogin(settings) : settings;
}

exports.getPdfReportSettingsForUserId = getPdfReportSettingsForUserId;
exports.slimPdfSettingsForLogin = slimPdfSettingsForLogin;
exports.serializePdfReportSettings = serialize;

function serialize(row) {
  if (!row) {
    return {
      companyName: '',
      companyAddress: '',
      companyPhone: '',
      strn: '',
      ntn: '',
      logo: '',
      signature: '',
      showLogo: true,
      showSignature: true,
      showCompanyName: true,
      showAddress: true,
      showPageNumbers: true,
      fbrEnabled: false,
      layout: 'classic',
      logoPosition: 'left',
      headerSubtitle: '',
      footerText: 'Confidential - For Internal Use Only',
      accentColor: '#014582',
      signatureLabel: 'Authorized Signature',
      fbrTestingNumber: ''
    };
  }

  return {
    id: row.id,
    companyName: row.companyName || '',
    companyAddress: row.companyAddress || '',
    companyPhone: row.companyPhone || '',
    strn: row.strn || '',
    ntn: row.ntn || '',
    logo: row.logo || '',
    signature: row.signature || '',
    showLogo: row.showLogo !== false,
    showSignature: row.showSignature !== false,
    showCompanyName: row.showCompanyName !== false,
    showAddress: row.showAddress !== false,
    showPageNumbers: row.showPageNumbers !== false,
    fbrEnabled: row.fbrEnabled === true,
    layout: row.layout || 'classic',
    logoPosition: row.logoPosition || 'left',
    headerSubtitle: row.headerSubtitle || '',
    footerText: row.footerText || 'Confidential - For Internal Use Only',
    accentColor: row.accentColor || '#014582',
    signatureLabel: row.signatureLabel || 'Authorized Signature',
    fbrTestingNumber: row.fbrTestingNumber || '',
    updatedAt: row.updatedAt
  };
}

function normalizeLayout(value, fallback = 'classic') {
  return ['classic', 'modern', 'minimal', 'sales_tax'].includes(value)
    ? value
    : fallback;
}

function normalizePosition(value, fallback = 'left') {
  return ['left', 'center', 'right'].includes(value) ? value : fallback;
}

function normalizeColor(value, fallback = '#014582') {
  return typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value)
    ? value
    : fallback;
}

// GET /api/pdf-report-settings
async function getSettings(req, res, purchase = false) {
  try {
    const userId = req.user.id;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, companyId: true }
    });

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const scopeKey = scopeKeyFor(user, purchase);
    const row = await pdfSettingsDelegate().findUnique({
      where: { scopeKey }
    });

    res.status(200).json({
      success: true,
      data: purchase ? serializePurchase(row) : serialize(row)
    });
  } catch (error) {
    console.error('Error getting PDF report settings:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
}

// PUT /api/pdf-report-settings
async function updateSettings(req, res, purchase = false) {
  try {
    const userId = req.user.id;
    const body = req.body || {};

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, companyId: true }
    });

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    let logo = body.logo;
    let signature = body.signature;

    // Ignore non-URL string "logo"/"signature" form fields that are not real URLs
    // (e.g. empty strings). Keep http(s) and data: URLs.
    const keepAsset = (value) => {
      if (!value || typeof value !== 'string') return '';
      const v = value.trim();
      if (v.startsWith('http://') || v.startsWith('https://') || v.startsWith('data:')) return v;
      return '';
    };
    logo = keepAsset(logo);
    signature = keepAsset(signature);

    if (req.files) {
      if (req.files.logo && req.files.logo[0]) {
        logo = (await resolveUploadedAsset(req.files.logo[0], 'pdf-report-settings/logo')) || logo;
      }
      if (req.files.signature && req.files.signature[0]) {
        signature =
          (await resolveUploadedAsset(req.files.signature[0], 'pdf-report-settings/signature')) ||
          signature;
      }
    }

    const scopeKey = scopeKeyFor(user, purchase);
    const existing = await pdfSettingsDelegate().findUnique({
      where: { scopeKey }
    });

    const payload = {
      companyId: user.companyId || null,
      userId: user.id,
      companyName:
        body.companyName !== undefined
          ? String(body.companyName)
          : existing?.companyName || '',
      companyAddress:
        body.companyAddress !== undefined
          ? String(body.companyAddress)
          : existing?.companyAddress || '',
      companyPhone:
        body.companyPhone !== undefined
          ? String(body.companyPhone)
          : existing?.companyPhone || '',
      strn:
        body.strn !== undefined ? String(body.strn) : existing?.strn || '',
      ntn: body.ntn !== undefined ? String(body.ntn) : existing?.ntn || '',
      logo: purchase && body.logo === '' && !logo ? '' : logo || existing?.logo || '',
      signature: purchase && body.signature === '' && !signature ? '' : signature || existing?.signature || '',
      showLogo: parseBool(body.showLogo, existing?.showLogo ?? true),
      showSignature: parseBool(
        body.showSignature,
        existing?.showSignature ?? true
      ),
      showCompanyName: parseBool(
        body.showCompanyName,
        existing?.showCompanyName ?? true
      ),
      showAddress: parseBool(body.showAddress, existing?.showAddress ?? true),
      showPageNumbers: parseBool(
        body.showPageNumbers,
        existing?.showPageNumbers ?? true
      ),
      fbrEnabled: purchase ? false : parseBool(body.fbrEnabled, existing?.fbrEnabled ?? false),
      layout: purchase
        ? normalizePurchaseLayout(body.layout, existing?.layout)
        : normalizeLayout(body.layout, existing?.layout || 'classic'),
      logoPosition: normalizePosition(
        body.logoPosition,
        existing?.logoPosition || 'left'
      ),
      headerSubtitle:
        body.headerSubtitle !== undefined
          ? String(body.headerSubtitle)
          : existing?.headerSubtitle || '',
      footerText:
        body.footerText !== undefined
          ? String(body.footerText)
          : (purchase ? existing?.footerText ?? 'Confidential - For Internal Use Only'
            : existing?.footerText || 'Confidential - For Internal Use Only'),
      accentColor: normalizeColor(
        body.accentColor,
        existing?.accentColor || '#014582'
      ),
      signatureLabel:
        body.signatureLabel !== undefined
          ? String(body.signatureLabel)
          : existing?.signatureLabel || 'Authorized Signature',
      fbrTestingNumber: purchase
        ? ''
        : String(body.fbrTestingNumber ?? existing?.fbrTestingNumber ?? '')
    };

    const row = await pdfSettingsDelegate().upsert({
      where: { scopeKey },
      create: {
        scopeKey,
        ...payload
      },
      update: payload
    });

    res.status(200).json({
      success: true,
      message: 'PDF report settings saved successfully',
      data: purchase ? serializePurchase(row) : serialize(row)
    });
  } catch (error) {
    console.error('Error updating PDF report settings:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
}

exports.getPdfReportSettings = (req, res) => getSettings(req, res);
exports.updatePdfReportSettings = (req, res) => updateSettings(req, res);
exports.getPurchasePdfSettings = (req, res) => getSettings(req, res, true);
exports.updatePurchasePdfSettings = (req, res) => updateSettings(req, res, true);

function reportPrintLayout(report, valid, useActiveCompany = false) {
  return async (req, res) => {
    try {
      const user = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { id: true, companyId: true }
      });
      if (!user) return res.status(404).json({ success: false, message: 'User not found' });

      const companyId = useActiveCompany && req.companyMode !== 'all'
        ? req.user.companyId || user.companyId : user.companyId;
      const scopeKey = `${report}:${scopeKeyFor({ ...user, companyId })}`;
      let row;
      if (req.method === 'PUT') {
        const layout = req.body?.layout;
        if (!valid.includes(layout)) {
          return res.status(400).json({ success: false, message: 'Invalid print layout' });
        }
        row = await pdfSettingsDelegate().upsert({
          where: { scopeKey },
          create: { scopeKey, companyId, userId: user.id, layout },
          update: { layout }
        });
      } else {
        row = await pdfSettingsDelegate().findUnique({ where: { scopeKey } });
      }
      return res.json({ success: true, data: { layout: valid.includes(row?.layout) ? row.layout : null } });
    } catch (error) {
      console.error(`Error syncing ${report} print layout:`, error);
      return res.status(500).json({ success: false, message: 'Could not sync print layout' });
    }
  };
}

exports.salesPrintLayout = reportPrintLayout('sales', ['classic_sale', 'sales_tax', 'procurement', 'confirmation', 'grid']);
exports.balanceSheetPrintLayout = reportPrintLayout('balance-sheet', ['standard', 'ledger', 'statement', 'blue'], true);
