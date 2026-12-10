'use strict';

/**
 * Company-scoped document numbering.
 * Settings → Invoice Numbers drives prefixes + counters for sales, purchases,
 * import, export, manufacturing and related create flows.
 */

const prisma = require('../prisma/client');

/** Canonical document types shown in Settings and used by allocateNextNumber. */
const DOCUMENT_TYPE_CATALOG = [
  // Domestic / warehouse
  { documentType: 'quotation', label: 'Quotation', prefix: 'QT', padLength: 4, sortOrder: 10 },
  { documentType: 'sale-order', label: 'Sale Order', prefix: 'SO', padLength: 4, sortOrder: 20 },
  { documentType: 'delivery', label: 'Delivery Note', prefix: 'DLV', padLength: 4, sortOrder: 30 },
  { documentType: 'sale-invoice', label: 'Sale Invoice', prefix: 'INV', padLength: 4, sortOrder: 40 },
  { documentType: 'sale-payment', label: 'Sales Payment', prefix: 'SP', padLength: 4, sortOrder: 45 },
  { documentType: 'sale-return', label: 'Sales Return', prefix: 'SR', padLength: 4, sortOrder: 46 },
  { documentType: 'sale-refund', label: 'Sales Refund', prefix: 'SRF', padLength: 4, sortOrder: 47 },
  { documentType: 'purchase-requisition', label: 'Purchase Requisition', prefix: 'PRQ', padLength: 4, sortOrder: 50 },
  { documentType: 'purchase-order', label: 'Purchase Order', prefix: 'PO', padLength: 4, sortOrder: 60 },
  { documentType: 'grn', label: 'Goods Receiving', prefix: 'GRN', padLength: 4, sortOrder: 70 },
  { documentType: 'purchase-invoice', label: 'Purchase Invoice', prefix: 'PINV', padLength: 4, sortOrder: 80 },
  { documentType: 'purchase-payment', label: 'Purchase Payment', prefix: 'PP', padLength: 4, sortOrder: 85 },
  { documentType: 'purchase-return', label: 'Purchase Return', prefix: 'PRET', padLength: 4, sortOrder: 86 },
  { documentType: 'purchase-credit-note', label: 'Purchase Credit Note', prefix: 'PCN', padLength: 4, sortOrder: 88 },
  { documentType: 'purchase-refund', label: 'Purchase Refund', prefix: 'PRF', padLength: 4, sortOrder: 87 },
  // Import
  { documentType: 'import-rfq', label: 'Import RFQ', prefix: 'RFQ', padLength: 4, sortOrder: 110 },
  { documentType: 'import-supplier-quotation', label: 'Import Supplier Quotation', prefix: 'ISQ', padLength: 4, sortOrder: 120 },
  { documentType: 'import-purchase-order', label: 'Import Purchase Order', prefix: 'IPO', padLength: 4, sortOrder: 130 },
  { documentType: 'import-shipment', label: 'Import Shipment', prefix: 'ISHP', padLength: 4, sortOrder: 140 },
  { documentType: 'import-customs', label: 'Import Customs Clearance', prefix: 'ICC', padLength: 4, sortOrder: 150 },
  { documentType: 'import-grn', label: 'Import GRN', prefix: 'IGRN', padLength: 4, sortOrder: 160 },
  { documentType: 'import-supplier-bill', label: 'Import Supplier Bill', prefix: 'IBILL', padLength: 4, sortOrder: 170 },
  // Export
  { documentType: 'export-inquiry', label: 'Export Inquiry', prefix: 'EINQ', padLength: 4, sortOrder: 210 },
  { documentType: 'export-quotation', label: 'Export Quotation', prefix: 'EQT', padLength: 4, sortOrder: 220 },
  { documentType: 'export-sales-order', label: 'Export Sales Order', prefix: 'ESO', padLength: 4, sortOrder: 230 },
  { documentType: 'export-proforma', label: 'Export Proforma Invoice', prefix: 'EPI', padLength: 4, sortOrder: 240 },
  { documentType: 'export-commercial-invoice', label: 'Export Commercial Invoice', prefix: 'ECI', padLength: 4, sortOrder: 250 },
  { documentType: 'export-packing-list', label: 'Export Packing List', prefix: 'EPL', padLength: 4, sortOrder: 260 },
  { documentType: 'export-shipment', label: 'Export Shipment', prefix: 'ESHP', padLength: 4, sortOrder: 270 },
  { documentType: 'export-customs', label: 'Export Shipping Bill', prefix: 'ESB', padLength: 4, sortOrder: 280 },
  { documentType: 'export-dispatch', label: 'Export Dispatch', prefix: 'EDISP', padLength: 4, sortOrder: 290 },
  { documentType: 'export-receipt', label: 'Export Receipt', prefix: 'XRCP', padLength: 4, sortOrder: 300 },
  { documentType: 'export-expense', label: 'Export Expense', prefix: 'XEXP', padLength: 4, sortOrder: 310 },
  // Manufacturing (Settings → Invoice Numbers → Manufacturing)
  { documentType: 'mfg-bom', label: 'BOM', prefix: 'BOM', padLength: 4, sortOrder: 400 },
  { documentType: 'mfg-routing', label: 'Routing', prefix: 'RT', padLength: 4, sortOrder: 410 },
  { documentType: 'mfg-workstation', label: 'Workstation', prefix: 'WS', padLength: 4, sortOrder: 420 },
  { documentType: 'mfg-machine', label: 'Machine', prefix: 'MC', padLength: 4, sortOrder: 430 },
  { documentType: 'mfg-work-order', label: 'Work Order', prefix: 'MFGWO', padLength: 4, sortOrder: 440 },
  { documentType: 'mfg-job-card', label: 'Job Card', prefix: 'JC', padLength: 4, sortOrder: 450 },
  { documentType: 'mfg-downtime', label: 'Downtime Entry', prefix: 'DT', padLength: 4, sortOrder: 460 },
  { documentType: 'mfg-production-plan', label: 'Production Plan', prefix: 'MFGPP', padLength: 4, sortOrder: 470 },
  { documentType: 'mfg-stock-entry', label: 'Stock Entry', prefix: 'MATSTE', padLength: 4, sortOrder: 480 },
  { documentType: 'mfg-mps', label: 'Master Production Schedule', prefix: 'MPS', padLength: 4, sortOrder: 490 },
  { documentType: 'mfg-mrp', label: 'MRP Run', prefix: 'MRP', padLength: 4, sortOrder: 500 },
  { documentType: 'mfg-material-reservation', label: 'Material Reservation', prefix: 'RES', padLength: 4, sortOrder: 510 },
  { documentType: 'mfg-material-issue', label: 'Material Issue', prefix: 'ISS', padLength: 4, sortOrder: 520 },
  { documentType: 'mfg-scrap', label: 'Scrap', prefix: 'SCR', padLength: 4, sortOrder: 530 },
  { documentType: 'mfg-rework', label: 'Rework', prefix: 'RW', padLength: 4, sortOrder: 540 },
  { documentType: 'mfg-quality-inspection', label: 'Quality Inspection', prefix: 'QI', padLength: 4, sortOrder: 550 },
  { documentType: 'mfg-maintenance-request', label: 'Maintenance Request', prefix: 'MR', padLength: 4, sortOrder: 560 },
  { documentType: 'mfg-maintenance-order', label: 'Maintenance Order', prefix: 'MNT', padLength: 4, sortOrder: 570 },
  { documentType: 'mfg-subcontract-vendor', label: 'Subcontract Vendor', prefix: 'SCV', padLength: 4, sortOrder: 580 },
  { documentType: 'mfg-subcontract-order', label: 'Subcontract Order', prefix: 'SCO', padLength: 4, sortOrder: 590 },
  { documentType: 'mfg-demand', label: 'Demand', prefix: 'DEM', padLength: 4, sortOrder: 600 },
  { documentType: 'mfg-bom-creator', label: 'BOM Creator', prefix: 'BOMC', padLength: 4, sortOrder: 610 },
  { documentType: 'mfg-bom-update-tool', label: 'BOM Update Tool', prefix: 'BOMUT', padLength: 4, sortOrder: 620 },
  { documentType: 'mfg-item-listing', label: 'Item Listing', prefix: 'ILT', padLength: 4, sortOrder: 630 },
  { documentType: 'mfg-shop-floor', label: 'Shop Floor Doc', prefix: 'SF', padLength: 4, sortOrder: 640 },
];

/** Map legacy / module prefixes → documentType for allocate-by-prefix helpers. */
const PREFIX_TO_DOCUMENT_TYPE = {
  QT: 'quotation',
  SO: 'sale-order',
  DLV: 'delivery',
  SI: 'sale-invoice',
  INV: 'sale-invoice',
  SP: 'sale-payment',
  SR: 'sale-return',
  SRF: 'sale-refund',
  PRQ: 'purchase-requisition',
  PR: 'purchase-requisition',
  PO: 'purchase-order',
  GRN: 'grn',
  PI: 'purchase-invoice',
  PINV: 'purchase-invoice',
  PP: 'purchase-payment',
  PRET: 'purchase-return',
  PRF: 'purchase-refund',
  RFQ: 'import-rfq',
  ISQ: 'import-supplier-quotation',
  IPO: 'import-purchase-order',
  ISHP: 'import-shipment',
  ICC: 'import-customs',
  IGRN: 'import-grn',
  IBILL: 'import-supplier-bill',
  EINQ: 'export-inquiry',
  EQT: 'export-quotation',
  ESO: 'export-sales-order',
  EPI: 'export-proforma',
  ECI: 'export-commercial-invoice',
  EPL: 'export-packing-list',
  ESHP: 'export-shipment',
  ESB: 'export-customs',
  EDISP: 'export-dispatch',
  XRCP: 'export-receipt',
  XEXP: 'export-expense',
  // Manufacturing (normalized prefixes — hyphens stripped)
  BOM: 'mfg-bom',
  RT: 'mfg-routing',
  WS: 'mfg-workstation',
  WC: 'mfg-workstation',
  MC: 'mfg-machine',
  MFGWO: 'mfg-work-order',
  MO: 'mfg-work-order',
  JC: 'mfg-job-card',
  WO: 'mfg-job-card',
  POJOB: 'mfg-job-card',
  DT: 'mfg-downtime',
  MFGPP: 'mfg-production-plan',
  MATSTE: 'mfg-stock-entry',
  MPS: 'mfg-mps',
  MRP: 'mfg-mrp',
  RES: 'mfg-material-reservation',
  ISS: 'mfg-material-issue',
  SCR: 'mfg-scrap',
  RW: 'mfg-rework',
  QI: 'mfg-quality-inspection',
  MR: 'mfg-maintenance-request',
  MNT: 'mfg-maintenance-order',
  SCV: 'mfg-subcontract-vendor',
  SCO: 'mfg-subcontract-order',
  DEM: 'mfg-demand',
  BOMC: 'mfg-bom-creator',
  BOMUT: 'mfg-bom-update-tool',
  ILT: 'mfg-item-listing',
  SF: 'mfg-shop-floor',
};

/** Manufacturing docs registry / resource key → documentType */
const MFG_RESOURCE_TO_DOCUMENT_TYPE = {
  bom: 'mfg-bom',
  routing: 'mfg-routing',
  workstation: 'mfg-workstation',
  'work-centers': 'mfg-workstation',
  machines: 'mfg-machine',
  'work-order': 'mfg-work-order',
  'production-orders': 'mfg-work-order',
  'job-card': 'mfg-job-card',
  'work-orders': 'mfg-job-card',
  'downtime-entry': 'mfg-downtime',
  'production-plan': 'mfg-production-plan',
  'stock-entry': 'mfg-stock-entry',
  mps: 'mfg-mps',
  'material-reservations': 'mfg-material-reservation',
  'material-issues': 'mfg-material-issue',
  scraps: 'mfg-scrap',
  reworks: 'mfg-rework',
  'quality-inspections': 'mfg-quality-inspection',
  'maintenance-requests': 'mfg-maintenance-request',
  'maintenance-orders': 'mfg-maintenance-order',
  'subcontract-vendors': 'mfg-subcontract-vendor',
  'subcontract-orders': 'mfg-subcontract-order',
  demands: 'mfg-demand',
  'bom-creator': 'mfg-bom-creator',
  'bom-update-tool': 'mfg-bom-update-tool',
};

function normalizePrefix(value, fallback = 'DOC') {
  const cleaned = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return cleaned || fallback;
}

function formatDocumentNumber(prefix, number, padLength = 4) {
  const p = normalizePrefix(prefix);
  const n = Math.max(1, Number(number) || 1);
  const pad = Math.max(1, Math.min(8, Number(padLength) || 4));
  return `${p}-${String(n).padStart(pad, '0')}`;
}

/**
 * Optional occupancy checks so allocateNextNumber can skip already-used numbers
 * when the series counter is behind existing documents.
 * Returns true when the formatted number is already taken for this company.
 */
const DOCUMENT_NUMBER_OCCUPANCY = {
  'sale-invoice': async (client, companyId, number) =>
    Boolean(
      await client.salesInvoice.findFirst({
        where: { companyId, invoiceNumber: number },
        select: { id: true },
      })
    ),
  'purchase-invoice': async (client, companyId, number) =>
    Boolean(
      await client.purchaseInvoice.findFirst({
        where: { companyId, invoiceNumber: number },
        select: { id: true },
      })
    ),
  'sale-order': async (client, companyId, number) =>
    Boolean(
      await client.order.findFirst({
        where: { companyId, orderNumber: number },
        select: { id: true },
      })
    ),
  'purchase-order': async (client, companyId, number) =>
    Boolean(
      await client.purchaseOrder.findFirst({
        where: { companyId, orderNumber: number },
        select: { id: true },
      })
    ),
  delivery: async (client, companyId, number) =>
    Boolean(
      await client.delivery.findFirst({
        where: { companyId, deliveryNumber: number },
        select: { id: true },
      })
    ),
};

function db() {
  return prisma;
}

async function loadSettingWithSeries(client, companyId) {
  return client.companyDocumentNumberingSetting.findUnique({
    where: { companyId },
    include: { series: { orderBy: { sortOrder: 'asc' } } },
  });
}

async function ensureCompanySeries(companyId, client = db()) {
  if (!companyId) {
    throw Object.assign(new Error('companyId is required for document numbering'), {
      statusCode: 400,
    });
  }

  let setting = await loadSettingWithSeries(client, companyId);

  if (!setting) {
    try {
      // Upsert avoids most races; still catch P2002 if two creates collide.
      setting = await client.companyDocumentNumberingSetting.upsert({
        where: { companyId },
        create: {
          companyId,
          allowManualInvoiceNumber: true,
          series: {
            create: DOCUMENT_TYPE_CATALOG.map((d) => ({
              companyId,
              documentType: d.documentType,
              label: d.label,
              prefix: d.prefix,
              nextNumber: 1,
              padLength: d.padLength,
              sortOrder: d.sortOrder,
              isActive: true,
            })),
          },
        },
        update: {},
        include: { series: { orderBy: { sortOrder: 'asc' } } },
      });
    } catch (err) {
      if (err?.code === 'P2002') {
        setting = await loadSettingWithSeries(client, companyId);
      } else {
        throw err;
      }
    }
  }

  if (!setting) {
    throw Object.assign(new Error('Failed to initialize document numbering for company'), {
      statusCode: 500,
    });
  }

  const existingTypes = new Set((setting.series || []).map((s) => s.documentType));
  const missing = DOCUMENT_TYPE_CATALOG.filter((d) => !existingTypes.has(d.documentType));
  if (missing.length) {
    await client.documentNumberSeries.createMany({
      data: missing.map((d) => ({
        companyId,
        settingId: setting.id,
        documentType: d.documentType,
        label: d.label,
        prefix: d.prefix,
        nextNumber: 1,
        padLength: d.padLength,
        sortOrder: d.sortOrder,
        isActive: true,
      })),
      skipDuplicates: true,
    });
    setting = await loadSettingWithSeries(client, companyId);
  }

  return setting;
}

function serializeSettings(setting) {
  return {
    id: setting.id,
    companyId: setting.companyId,
    allowManualInvoiceNumber: Boolean(setting.allowManualInvoiceNumber),
    series: (setting.series || []).map((s) => ({
      id: s.id,
      documentType: s.documentType,
      label: s.label,
      prefix: s.prefix,
      nextNumber: s.nextNumber,
      padLength: s.padLength,
      sortOrder: s.sortOrder,
      isActive: s.isActive,
      preview: formatDocumentNumber(s.prefix, s.nextNumber, s.padLength),
    })),
    updatedAt: setting.updatedAt,
  };
}

async function getSettings(companyId) {
  const setting = await ensureCompanySeries(companyId);
  return serializeSettings(setting);
}

async function updateSettings(companyId, payload = {}) {
  const setting = await ensureCompanySeries(companyId);
  const allowManual =
    payload.allowManualInvoiceNumber != null
      ? Boolean(payload.allowManualInvoiceNumber)
      : setting.allowManualInvoiceNumber;

  const seriesInput = Array.isArray(payload.series) ? payload.series : [];

  await prisma.$transaction(async (tx) => {
    await tx.companyDocumentNumberingSetting.update({
      where: { id: setting.id },
      data: { allowManualInvoiceNumber: allowManual },
    });

    for (const row of seriesInput) {
      const documentType = String(row.documentType || '').trim();
      if (!documentType) continue;

      const catalog = DOCUMENT_TYPE_CATALOG.find((d) => d.documentType === documentType);
      const prefix = normalizePrefix(row.prefix, catalog?.prefix || 'DOC');
      const nextNumber = Math.max(1, parseInt(row.nextNumber, 10) || 1);
      const padLength = Math.max(1, Math.min(8, parseInt(row.padLength, 10) || catalog?.padLength || 4));
      const label = String(row.label || catalog?.label || documentType).trim();
      const sortOrder =
        Number.isFinite(Number(row.sortOrder)) && row.sortOrder != null
          ? Number(row.sortOrder)
          : catalog?.sortOrder || 0;
      const isActive = row.isActive == null ? true : Boolean(row.isActive);

      await tx.documentNumberSeries.upsert({
        where: {
          companyId_documentType: { companyId, documentType },
        },
        create: {
          companyId,
          settingId: setting.id,
          documentType,
          label,
          prefix,
          nextNumber,
          padLength,
          sortOrder,
          isActive,
        },
        update: {
          label,
          prefix,
          nextNumber,
          padLength,
          sortOrder,
          isActive,
        },
      });
    }
  });

  return getSettings(companyId);
}

/**
 * Atomically allocate the next number for a document type.
 * @param {string} companyId
 * @param {string} documentType
 * @param {{ tx?: any, manualNumber?: string|null }} [opts]
 * @returns {Promise<string>} formatted document number e.g. SO-0001
 */
async function allocateNextNumber(companyId, documentType, opts = {}) {
  const { tx, manualNumber } = opts;
  const client = tx || prisma;
  const type = String(documentType || '').trim();
  if (!companyId) {
    throw Object.assign(new Error('companyId is required to allocate a document number'), {
      statusCode: 400,
    });
  }
  if (!type) {
    throw Object.assign(new Error('documentType is required to allocate a document number'), {
      statusCode: 400,
    });
  }

  // Ensure defaults exist (uses root client if nested tx can't create setting easily)
  if (!tx) {
    await ensureCompanySeries(companyId, client);
  } else {
    // Inside an outer tx: ensure series row exists without nested interactive txn
    const existing = await client.documentNumberSeries.findUnique({
      where: { companyId_documentType: { companyId, documentType: type } },
    });
    if (!existing) {
      await ensureCompanySeries(companyId, client);
    }
  }

  const setting = await client.companyDocumentNumberingSetting.findUnique({
    where: { companyId },
  });

  const manual = manualNumber != null ? String(manualNumber).trim() : '';
  if (manual) {
    if (setting && !setting.allowManualInvoiceNumber) {
      throw Object.assign(
        new Error('Manual document numbers are disabled in Settings → Invoice Numbers'),
        { statusCode: 400 }
      );
    }
    // Per settings UX: custom number used as-is; counter does not advance
    return manual;
  }

  const series = await client.documentNumberSeries.findUnique({
    where: { companyId_documentType: { companyId, documentType: type } },
  });

  if (!series || !series.isActive) {
    const catalog = DOCUMENT_TYPE_CATALOG.find((d) => d.documentType === type);
    const prefix = catalog?.prefix || type.toUpperCase().slice(0, 4);
    // Last-resort fallback without DB (should be rare)
    const stamp = Date.now().toString().slice(-6);
    return `${prefix}-${stamp}`;
  }

  // Skip numbers already used (counter can lag after imports / failed creates /
  // legacy global uniqueness). Advance until a free company-scoped number is found.
  const occupancyCheck = DOCUMENT_NUMBER_OCCUPANCY[type] || null;
  let candidate = Number(series.nextNumber) || 1;
  let formatted = formatDocumentNumber(series.prefix, candidate, series.padLength);
  let safety = 0;
  while (occupancyCheck && safety < 100) {
    const taken = await occupancyCheck(client, companyId, formatted);
    if (!taken) break;
    candidate += 1;
    formatted = formatDocumentNumber(series.prefix, candidate, series.padLength);
    safety += 1;
  }

  await client.documentNumberSeries.update({
    where: { id: series.id },
    data: { nextNumber: candidate + 1 },
  });

  return formatted;
}

/**
 * Allocate by legacy prefix (import/export helpers).
 */
async function allocateNextNumberByPrefix(companyId, prefix, opts = {}) {
  const normalized = normalizePrefix(prefix);
  const documentType = PREFIX_TO_DOCUMENT_TYPE[normalized];
  if (documentType) {
    return allocateNextNumber(companyId, documentType, opts);
  }
  // Unknown prefix: still create an ad-hoc series under that prefix as type
  const adHocType = `custom-${normalized.toLowerCase()}`;
  const client = opts.tx || prisma;
  let setting = await client.companyDocumentNumberingSetting.findUnique({
    where: { companyId },
  });
  if (!setting) {
    await ensureCompanySeries(companyId, opts.tx ? prisma : client);
    setting = await client.companyDocumentNumberingSetting.findUnique({
      where: { companyId },
    });
  }
  await client.documentNumberSeries.upsert({
    where: { companyId_documentType: { companyId, documentType: adHocType } },
    create: {
      companyId,
      settingId: setting.id,
      documentType: adHocType,
      label: normalized,
      prefix: normalized,
      nextNumber: 1,
      padLength: 4,
      sortOrder: 900,
      isActive: true,
    },
    update: {},
  });
  return allocateNextNumber(companyId, adHocType, opts);
}

async function isManualAllowed(companyId, client = db()) {
  if (!companyId) return true;
  const setting = await client.companyDocumentNumberingSetting.findUnique({
    where: { companyId },
    select: { allowManualInvoiceNumber: true },
  });
  if (!setting) return true;
  return Boolean(setting.allowManualInvoiceNumber);
}

/**
 * Allocate a manufacturing document number from Settings → Invoice Numbers.
 * Prefers resource/documentType mapping; falls back to prefix mapping.
 */
async function allocateManufacturingNumber(companyId, { resource, documentType, prefix, tx, manualNumber } = {}) {
  const type =
    (documentType && String(documentType).trim()) ||
    (resource && MFG_RESOURCE_TO_DOCUMENT_TYPE[String(resource)]) ||
    null;
  if (type) {
    return allocateNextNumber(companyId, type, { tx, manualNumber });
  }
  if (prefix) {
    return allocateNextNumberByPrefix(companyId, prefix, { tx, manualNumber });
  }
  throw Object.assign(new Error('Manufacturing number requires resource, documentType, or prefix'), {
    statusCode: 400,
  });
}

module.exports = {
  DOCUMENT_TYPE_CATALOG,
  PREFIX_TO_DOCUMENT_TYPE,
  MFG_RESOURCE_TO_DOCUMENT_TYPE,
  formatDocumentNumber,
  ensureCompanySeries,
  getSettings,
  updateSettings,
  allocateNextNumber,
  allocateNextNumberByPrefix,
  allocateManufacturingNumber,
  isManualAllowed,
};
