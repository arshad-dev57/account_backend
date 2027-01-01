const ExcelJS = require('exceljs');
const { jsPDF } = require('jspdf');
const prisma = require('../prisma/client');

function round2(n) {
  const num = Number(n) || 0;
  return Math.round(num * 100) / 100;
}

function dayStart(val) {
  if (!val) return null;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function dayEnd(val) {
  if (!val) return null;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCHours(23, 59, 59, 999);
  return d;
}

function balanceLabelFields(balance) {
  const b = round2(balance);
  return {
    balance: b,
    balanceType: b > 0 ? 'Receivable' : b < 0 ? 'Payable' : 'Settled',
    receivableBalance: b > 0 ? b : 0,
    payableBalance: b < 0 ? round2(Math.abs(b)) : 0,
  };
}

/**
 * Compute legacy + live combined balances for a list of customerIds and/or supplierIds.
 * Sign convention: positive = Receivable (party owes us), negative = Payable (we owe party).
 */
async function getPartyBalanceMap(companyId, { customerIds = [], supplierIds = [], statementPrecision = false } = {}) {
  // Statements round individual lines before adding them, not the final database sum.
  async function aggregate(model, args) {
    if (!statementPrecision) return model.groupBy(args);
    const [key] = args.by, fields = Object.keys(args._sum);
    const rows = await model.findMany({where:args.where, select:{[key]:true,...args._sum}});
    const sums = new Map();
    for (const row of rows) {
      const sum = sums.get(row[key]) || {};
      for (const f of fields) sum[f] = (sum[f] || 0) + Math.round(Number(row[f] || 0)*100);
      sums.set(row[key],sum);
    }
    return Array.from(sums, ([id,sum])=>({[key]:id,_sum:Object.fromEntries(fields.map(f=>[f,sum[f]/100]))}));
  }
  const legacyByCustomer = new Map();
  const legacyBySupplier = new Map();
  const bothCustomerToSupplier = new Map();
  const bothSupplierToCustomer = new Map();

  if (customerIds.length || supplierIds.length) {
    const legacyParties = await prisma.legacyParty.findMany({
      where: {
        companyId,
        OR: [
          ...(customerIds.length ? [{ customerId: { in: customerIds } }] : []),
          ...(supplierIds.length ? [{ supplierId: { in: supplierIds } }] : []),
        ],
      },
      select: { id: true, customerId: true, supplierId: true, role: true, legacyPartyId: true },
      ...(statementPrecision && {orderBy:{legacyPartyId:'asc'}}),
    });

    if (legacyParties.length) {
      const partyIds = legacyParties.map((p) => p.id);
      const aggs = await aggregate(prisma.legacyLedgerEntry,{
        by: ['partyId'],
        where: { companyId, partyId: { in: partyIds },type:{not:'VOID_PAYMENT_IN'} },
        _sum: { debit: true, credit: true },
      });
      const sumByParty = new Map(
        aggs.map((a) => [
          a.partyId,
          round2((Number(a._sum.debit) || 0) - (Number(a._sum.credit) || 0)),
        ])
      );

      for (const lp of legacyParties) {
        if (statementPrecision && (customerIds.length ? legacyByCustomer.has(lp.customerId) : legacyBySupplier.has(lp.supplierId))) continue;
        const bal = sumByParty.get(lp.id) || 0;
        if (lp.customerId) {
          legacyByCustomer.set(lp.customerId, round2((legacyByCustomer.get(lp.customerId) || 0) + bal));
        }
        if (lp.supplierId) {
          legacyBySupplier.set(lp.supplierId, round2((legacyBySupplier.get(lp.supplierId) || 0) + bal));
        }
        if (lp.customerId && lp.supplierId) {
          bothCustomerToSupplier.set(lp.customerId, lp.supplierId);
          bothSupplierToCustomer.set(lp.supplierId, lp.customerId);
        }
      }
    }
  }

  const allCustIds = Array.from(new Set([...customerIds, ...bothSupplierToCustomer.values()]));
  const allSuppIds = Array.from(new Set([...supplierIds, ...bothCustomerToSupplier.values()]));

  const liveByCustomer = new Map();
  if (allCustIds.length) {
    const [invAgg, payAgg, cnAgg] = await Promise.all([
      aggregate(prisma.salesInvoice,{
        by: ['customerId'],
        where: {
          companyId,
          customerId: { in: allCustIds },
          isDeleted: false,
          isActive: true,
          invoiceStatus: { not: 'Cancelled' },
        },
        _sum: { grandTotal: true },
      }),
      aggregate(prisma.salesPaymentReceived,{
        by: ['customerId'],
        where: {
          companyId,
          customerId: { in: allCustIds },
          isDeleted: false,
          isActive: true,
          status: { not: 'Cancelled' },
        },
        _sum: { amount: true },
      }),
      aggregate(prisma.creditNote,{
        by: ['customerId'],
        where: {
          companyId,
          customerId: { in: allCustIds },
        },
        _sum: { amount: true },
      }),
    ]);

    for (const r of invAgg) {
      liveByCustomer.set(r.customerId, round2((liveByCustomer.get(r.customerId) || 0) + (Number(r._sum.grandTotal) || 0)));
    }
    for (const r of payAgg) {
      liveByCustomer.set(r.customerId, round2((liveByCustomer.get(r.customerId) || 0) - (Number(r._sum.amount) || 0)));
    }
    for (const r of cnAgg) {
      liveByCustomer.set(r.customerId, round2((liveByCustomer.get(r.customerId) || 0) - (Number(r._sum.amount) || 0)));
    }
  }

  const liveBySupplier = new Map();
  if (allSuppIds.length) {
    const [piAgg, billAgg, ppAgg, prAgg, pcnAgg] = await Promise.all([
      aggregate(prisma.purchaseInvoice,{
        by: ['supplierId'],
        where: {
          companyId,
          supplierId: { in: allSuppIds },
          isActive: true,
          isDeleted: false,
          invoiceStatus: { not: 'Cancelled' },
        },
        _sum: { grandTotal: true },
      }),
      aggregate(prisma.bill,{
        by: ['vendorId'],
        where: {
          companyId,
          vendorId: { in: allSuppIds },
          status: { not: 'Cancelled' },
        },
        _sum: { totalAmount: true },
      }),
      aggregate(prisma.purchasePaymentMake,{
        by: ['supplierId'],
        where: {
          companyId,
          supplierId: { in: allSuppIds },
          isActive: true,
          isDeleted: false,
          status: { not: 'Cancelled' },
        },
        _sum: { amount: true },
      }),
      aggregate(prisma.purchaseReturn,{
        by: ['supplierId'],
        where: {
          companyId,
          supplierId: { in: allSuppIds },
          isActive: true,
          isDeleted: false,
          status: { not: 'Cancelled' },
        },
        _sum: { grandTotal: true },
      }),
      aggregate(prisma.purchaseCreditNote,{
        by: ['supplierId'],
        where: {
          companyId,
          supplierId: { in: allSuppIds },
          isActive: true,
          isDeleted: false,
          status: { not: 'Cancelled' },
        },
        _sum: { amount: true },
      }),
    ]);

    for (const r of piAgg) {
      liveBySupplier.set(r.supplierId, round2((liveBySupplier.get(r.supplierId) || 0) - (Number(r._sum.grandTotal) || 0)));
    }
    for (const r of billAgg) {
      liveBySupplier.set(r.vendorId, round2((liveBySupplier.get(r.vendorId) || 0) - (Number(r._sum.totalAmount) || 0)));
    }
    for (const r of ppAgg) {
      liveBySupplier.set(r.supplierId, round2((liveBySupplier.get(r.supplierId) || 0) + (Number(r._sum.amount) || 0)));
    }
    for (const r of prAgg) {
      liveBySupplier.set(r.supplierId, round2((liveBySupplier.get(r.supplierId) || 0) + (Number(r._sum.grandTotal) || 0)));
    }
    for (const r of pcnAgg) {
      liveBySupplier.set(r.supplierId, round2((liveBySupplier.get(r.supplierId) || 0) + (Number(r._sum.amount) || 0)));
    }
  }

  const customerBalances = new Map();
  for (const cid of customerIds) {
    const leg = legacyByCustomer.get(cid) || 0;
    const linkedSupp = bothCustomerToSupplier.get(cid);
    const live = round2((liveByCustomer.get(cid) || 0) + (linkedSupp ? liveBySupplier.get(linkedSupp) || 0 : 0));
    customerBalances.set(cid, {
      legacyBalance: leg,
      liveBalance: live,
      ...balanceLabelFields(leg + live),
    });
  }

  const supplierBalances = new Map();
  for (const sid of supplierIds) {
    const leg = legacyBySupplier.get(sid) || 0;
    const linkedCust = bothSupplierToCustomer.get(sid);
    const live = round2((liveBySupplier.get(sid) || 0) + (linkedCust ? liveByCustomer.get(linkedCust) || 0 : 0));
    supplierBalances.set(sid, {
      legacyBalance: leg,
      liveBalance: live,
      ...balanceLabelFields(leg + live),
    });
  }

  return { customerBalances, supplierBalances };
}

/**
 * Build merged historical + live ledger for a customer or supplier.
 * Includes date-range filtering with opening balance brought forward and expandable bill items.
 */
async function buildMergedPartyLedger({
  companyId,
  customerId = null,
  supplierId = null,
  startDate = null,
  endDate = null,
  includeItems = true,
  includeLegacyItems = includeItems,
}) {
  const start = dayStart(startDate);
  const end = dayEnd(endDate);

  let legacyParty = null;
  if (customerId || supplierId) {
    legacyParty = await prisma.legacyParty.findFirst({
      orderBy:{legacyPartyId:'asc'},
      where: {
        companyId,
        OR: [
          ...(customerId ? [{ customerId }] : []),
          ...(supplierId ? [{ supplierId }] : []),
        ],
      },
    });
  }

  const effCustomerId = customerId || legacyParty?.customerId || null;
  const effSupplierId = supplierId || legacyParty?.supplierId || null;

  const allLines = [];

  // 1. Legacy ledger entries
  if (legacyParty) {
    const legacyEntries = await prisma.legacyLedgerEntry.findMany({
      where: { companyId, partyId: legacyParty.id,type:{not:'VOID_PAYMENT_IN'} },
      orderBy: [{ date: 'asc' }, { legacyTxnId: 'asc' }],
      include: includeLegacyItems
        ? {
            items: {
              orderBy: { legacyLineId: 'asc' },
            },
          }
        : undefined,
    });

    for (const e of legacyEntries) {
      const debit = round2(e.debit);
      const credit = round2(e.credit);
      const headerAmount = debit > 0 ? debit : credit;
      const items = (e.items || []).map((it) => ({
        id: it.id,
        legacyLineId: it.legacyLineId,
        legacyItemId: it.legacyItemId,
        itemName: it.itemName,
        quantity: Number(it.quantity) || 0,
        unitPrice: Number(it.unitPrice) || 0,
        lineTotal: Number(it.lineTotal) || 0,
        tax: Number(it.tax) || 0,
        discount: Number(it.discount) || 0,
        legacyUnitId: it.legacyUnitId,
        unitName: it.unitName || '',
      }));
      const itemsTotal = round2(items.reduce((s, it) => s + it.lineTotal, 0));
      const adjustment =
        items.length > 0 && Math.abs(headerAmount - itemsTotal) > 0.005
          ? round2(headerAmount - itemsTotal)
          : 0;

      allLines.push({
        id: e.id,
        source: 'legacy',
        legacyTxnId: e.legacyTxnId,
        date: e.date,
        documentType: e.type,
        type: e.type,
        documentNumber: e.refNo || String(e.legacyTxnId),
        refNo: e.refNo || String(e.legacyTxnId),
        description: e.description || e.type,
        debit,
        credit,
        items,
        itemsTotal,
        adjustment,
        hasItems: items.length > 0,
      });
    }
  }

  // 2. Live customer transactions
  if (effCustomerId) {
    const [salesInvoices, salesPayments, creditNotes] = await Promise.all([
      prisma.salesInvoice.findMany({
        where: {
          companyId,
          customerId: effCustomerId,
          isDeleted: false,
          isActive: true,
          invoiceStatus: { not: 'Cancelled' },
        },
        include: includeItems ? { items: true } : undefined,
        orderBy: { invoiceDate: 'asc' },
      }),
      prisma.salesPaymentReceived.findMany({
        where: {
          companyId,
          customerId: effCustomerId,
          isDeleted: false,
          isActive: true,
          status: { not: 'Cancelled' },
        },
        orderBy: { paymentDate: 'asc' },
      }),
      prisma.creditNote.findMany({
        where: { companyId, customerId: effCustomerId },
        orderBy: { date: 'asc' },
      }),
    ]);

    for (const inv of salesInvoices) {
      const items = (inv.items || []).map((it) => ({
        id: it.id,
        itemName: it.productName || it.description || 'Item',
        quantity: Number(it.quantity) || 0,
        unitPrice: Number(it.unitPrice) || 0,
        lineTotal: Number(it.totalAmount ?? it.lineTotal) || 0,
        unitName: it.unit || '',
      }));
      allLines.push({
        id: inv.id,
        source: 'live',
        date: inv.invoiceDate,
        documentType: 'Invoice',
        type: 'SALE',
        documentNumber: inv.invoiceNumber,
        refNo: inv.invoiceNumber,
        description: `Sales Invoice #${inv.invoiceNumber}`,
        debit: round2(inv.grandTotal),
        credit: 0,
        items,
        itemsTotal: round2(items.reduce((s, it) => s + it.lineTotal, 0)),
        adjustment: 0,
        hasItems: items.length > 0,
      });
    }

    for (const p of salesPayments) {
      allLines.push({
        id: p.id,
        source: 'live',
        date: p.paymentDate,
        documentType: 'Payment',
        type: 'PAYMENT_IN',
        documentNumber: p.paymentNumber,
        refNo: p.paymentNumber,
        description: `Payment Received #${p.paymentNumber} (${p.paymentMethod || 'Cash'})`,
        debit: 0,
        credit: round2(p.amount),
        items: [],
        itemsTotal: 0,
        adjustment: 0,
        hasItems: false,
      });
    }

    for (const cn of creditNotes) {
      allLines.push({
        id: cn.id,
        source: 'live',
        date: cn.date || cn.createdAt,
        documentType: 'Credit Note',
        type: 'CREDIT_NOTE',
        documentNumber: cn.creditNumber || 'CN',
        refNo: cn.creditNumber || 'CN',
        description: `Credit Note #${cn.creditNumber || ''}`,
        debit: 0,
        credit: round2(cn.amount),
        items: [],
        itemsTotal: 0,
        adjustment: 0,
        hasItems: false,
      });
    }
  }

  // 3. Live supplier transactions
  if (effSupplierId) {
    const [purchaseInvoices, bills, purchasePayments, purchaseReturns, purchaseCredits] = await Promise.all([
      prisma.purchaseInvoice.findMany({
        where: {
          companyId,
          supplierId: effSupplierId,
          isActive: true,
          isDeleted: false,
          invoiceStatus: { not: 'Cancelled' },
        },
        include: includeItems ? { items: true } : undefined,
        orderBy: { invoiceDate: 'asc' },
      }),
      prisma.bill.findMany({
        where: { companyId, vendorId: effSupplierId, status: { not: 'Cancelled' } },
        orderBy: { date: 'asc' },
      }),
      prisma.purchasePaymentMake.findMany({
        where: {
          companyId,
          supplierId: effSupplierId,
          isActive: true,
          isDeleted: false,
          status: { not: 'Cancelled' },
        },
        orderBy: { paymentDate: 'asc' },
      }),
      prisma.purchaseReturn.findMany({
        where: {
          companyId,
          supplierId: effSupplierId,
          isActive: true,
          isDeleted: false,
          status: { not: 'Cancelled' },
        },
        orderBy: { returnDate: 'asc' },
      }),
      prisma.purchaseCreditNote.findMany({
        where: {
          companyId,
          supplierId: effSupplierId,
          isActive: true,
          isDeleted: false,
          status: { not: 'Cancelled' },
        },
        orderBy: { creditDate: 'asc' },
      }),
    ]);

    for (const inv of purchaseInvoices) {
      const items = (inv.items || []).map((it) => ({
        id: it.id,
        itemName: it.productName || it.description || 'Item',
        quantity: Number(it.quantity) || 0,
        unitPrice: Number(it.unitPrice) || 0,
        lineTotal: Number(it.totalAmount ?? it.lineTotal) || 0,
        unitName: it.unit || '',
      }));
      allLines.push({
        id: inv.id,
        source: 'live',
        date: inv.invoiceDate,
        documentType: 'Purchase Invoice',
        type: 'PURCHASE',
        documentNumber: inv.invoiceNumber,
        refNo: inv.invoiceNumber,
        description: `Purchase Invoice #${inv.invoiceNumber}`,
        debit: 0,
        credit: round2(inv.grandTotal),
        items,
        itemsTotal: round2(items.reduce((s, it) => s + it.lineTotal, 0)),
        adjustment: 0,
        hasItems: items.length > 0,
      });
    }

    for (const bill of bills) {
      allLines.push({
        id: bill.id,
        source: 'live',
        date: bill.date,
        documentType: 'Vendor Bill',
        type: 'PURCHASE',
        documentNumber: bill.billNumber,
        refNo: bill.billNumber,
        description: `Vendor Bill #${bill.billNumber}`,
        debit: 0,
        credit: round2(bill.totalAmount),
        items: [],
        itemsTotal: 0,
        adjustment: 0,
        hasItems: false,
      });
    }

    for (const p of purchasePayments) {
      allLines.push({
        id: p.id,
        source: 'live',
        date: p.paymentDate,
        documentType: 'Payment Made',
        type: 'PAYMENT_OUT',
        documentNumber: p.paymentNumber,
        refNo: p.paymentNumber,
        description: `Payment Made #${p.paymentNumber} (${p.paymentMethod || 'Cash'})`,
        debit: round2(p.amount),
        credit: 0,
        items: [],
        itemsTotal: 0,
        adjustment: 0,
        hasItems: false,
      });
    }

    for (const ret of purchaseReturns) {
      allLines.push({
        id: ret.id,
        source: 'live',
        date: ret.returnDate,
        documentType: 'Purchase Return',
        type: 'PURCHASE_RETURN',
        documentNumber: ret.returnNumber,
        refNo: ret.returnNumber,
        description: `Purchase Return #${ret.returnNumber}`,
        debit: round2(ret.grandTotal),
        credit: 0,
        items: [],
        itemsTotal: 0,
        adjustment: 0,
        hasItems: false,
      });
    }

    for (const cn of purchaseCredits) {
      allLines.push({
        id: cn.id,
        source: 'live',
        date: cn.creditDate,
        documentType: 'Supplier Credit Note',
        type: 'CREDIT_NOTE',
        documentNumber: cn.creditNumber,
        refNo: cn.creditNumber,
        description: `Supplier Credit Note #${cn.creditNumber}`,
        debit: round2(cn.amount),
        credit: 0,
        items: [],
        itemsTotal: 0,
        adjustment: 0,
        hasItems: false,
      });
    }
  }

  // Sort chronologically: date ASC, then legacyTxnId ASC (legacy before live on same day)
  allLines.sort((a, b) => {
    const da = new Date(a.date).toISOString().slice(0, 10);
    const db = new Date(b.date).toISOString().slice(0, 10);
    if (da !== db) return da < db ? -1 : 1;
    if (a.legacyTxnId != null && b.legacyTxnId != null) {
      return a.legacyTxnId - b.legacyTxnId;
    }
    if (a.legacyTxnId != null) return -1;
    if (b.legacyTxnId != null) return 1;
    return new Date(a.date).getTime() - new Date(b.date).getTime();
  });

  // Split by startDate / endDate
  let openingBalance = 0;
  const filteredLines = [];
  for (const line of allLines) {
    const dt = new Date(line.date);
    if (start && dt < start) {
      openingBalance = round2(openingBalance + line.debit - line.credit);
      continue;
    }
    if (end && dt > end) {
      continue;
    }
    filteredLines.push(line);
  }

  let runningBalance = openingBalance;
  let totalDebit = 0;
  let totalCredit = 0;

  const formattedLines = filteredLines.map((line) => {
    runningBalance = round2(runningBalance + line.debit - line.credit);
    totalDebit = round2(totalDebit + line.debit);
    totalCredit = round2(totalCredit + line.credit);
    return {
      ...line,
      runningBalance,
    };
  });

  return {
    legacyParty,
    summary: {
      openingBalance: round2(openingBalance),
      totalDebit: round2(totalDebit),
      totalCredit: round2(totalCredit),
      closingBalance: round2(runningBalance),
      ...balanceLabelFields(runningBalance),
    },
    lines: formattedLines,
  };
}

/**
 * Generate Excel (.xlsx) buffer for party ledger
 */
async function generateLedgerExcel({ partyName, partyCode, currency = 'PKR', startDate, endDate, ledgerData }) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Party Ledger');

  ws.addRow([`Party Ledger: ${partyName}${partyCode ? ` (${partyCode})` : ''}`]).font = { bold: true, size: 14 };
  ws.addRow([
    `Period: ${startDate || 'Beginning'} to ${endDate || 'Present'}`,
    `Currency: ${currency}`,
  ]);
  ws.addRow([
    'Opening Balance Brought Forward',
    ledgerData.summary.openingBalance,
    ledgerData.summary.openingBalance >= 0 ? 'Receivable' : 'Payable',
  ]).font = { bold: true };
  ws.addRow([]);

  const headerRow = ws.addRow([
    'Date',
    'Type',
    'Ref No',
    'Description',
    `Debit (${currency})`,
    `Credit (${currency})`,
    `Running Balance (${currency})`,
  ]);
  headerRow.font = { bold: true };

  for (const line of ledgerData.lines) {
    ws.addRow([
      new Date(line.date).toISOString().slice(0, 10),
      line.type || line.documentType,
      line.refNo || line.documentNumber || '',
      line.description || '',
      line.debit || 0,
      line.credit || 0,
      line.runningBalance || 0,
    ]);
  }

  ws.addRow([]);
  ws.addRow([
    'Closing Balance',
    '',
    '',
    ledgerData.summary.balanceType,
    ledgerData.summary.totalDebit,
    ledgerData.summary.totalCredit,
    ledgerData.summary.closingBalance,
  ]).font = { bold: true };

  ws.columns.forEach((col) => {
    col.width = 20;
  });
  ws.getColumn(4).width = 36;

  return wb.xlsx.writeBuffer();
}

/**
 * Generate PDF buffer for party ledger ('summary' or 'detailed')
 */
function generateLedgerPdf({ partyName, partyCode, currency = 'PKR', startDate, endDate, ledgerData, mode = 'summary' }) {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
  const pageHeight = doc.internal.pageSize.getHeight();
  let y = 40;

  const ensureSpace = (needed = 18) => {
    if (y + needed > pageHeight - 40) {
      doc.addPage();
      y = 40;
    }
  };

  doc.setFontSize(14);
  doc.text(`Party Ledger - ${partyName}${partyCode ? ` (${partyCode})` : ''}`, 40, y);
  y += 18;
  doc.setFontSize(9);
  doc.text(
    `Period: ${startDate || 'Beginning'} to ${endDate || 'Present'}   |   Currency: ${currency}   |   Mode: ${mode}`,
    40,
    y
  );
  y += 16;
  doc.text(
    `Opening Balance B/F: ${ledgerData.summary.openingBalance.toFixed(2)}   |   Closing Balance: ${ledgerData.summary.closingBalance.toFixed(2)} (${ledgerData.summary.balanceType})`,
    40,
    y
  );
  y += 20;

  // Header
  doc.setFontSize(8);
  doc.text('Date', 40, y);
  doc.text('Type', 100, y);
  doc.text('Ref', 175, y);
  doc.text('Description', 235, y);
  doc.text('Debit', 395, y, { align: 'right' });
  doc.text('Credit', 465, y, { align: 'right' });
  doc.text('Balance', 555, y, { align: 'right' });
  y += 6;
  doc.line(40, y, 555, y);
  y += 12;

  for (const line of ledgerData.lines) {
    ensureSpace(16);
    const dt = new Date(line.date).toISOString().slice(0, 10);
    doc.text(dt, 40, y);
    doc.text(String(line.type || line.documentType || '').slice(0, 14), 100, y);
    doc.text(String(line.refNo || line.documentNumber || '').slice(0, 10), 175, y);
    doc.text(String(line.description || '').slice(0, 26), 235, y);
    doc.text((line.debit || 0).toFixed(2), 395, y, { align: 'right' });
    doc.text((line.credit || 0).toFixed(2), 465, y, { align: 'right' });
    doc.text((line.runningBalance || 0).toFixed(2), 555, y, { align: 'right' });
    y += 13;

    if (mode === 'detailed' && Array.isArray(line.items) && line.items.length > 0) {
      for (const it of line.items) {
        ensureSpace(12);
        const unitLabel = it.unitName ? ` ${it.unitName}` : it.legacyUnitId ? ` (U#${it.legacyUnitId})` : '';
        const itemDesc = `  - ${String(it.itemName).slice(0, 34)} (${it.quantity}${unitLabel} x ${it.unitPrice.toFixed(2)})`;
        doc.setFontSize(7);
        doc.text(itemDesc, 60, y);
        doc.text(it.lineTotal.toFixed(2), 465, y, { align: 'right' });
        y += 11;
      }
      if (line.adjustment && Math.abs(line.adjustment) > 0.005) {
        ensureSpace(12);
        doc.setFontSize(7);
        doc.text('  - Adjustment (discount / tax / round-off)', 60, y);
        doc.text(line.adjustment.toFixed(2), 465, y, { align: 'right' });
        y += 11;
      }
      doc.setFontSize(8);
    }
  }

  return Buffer.from(doc.output('arraybuffer'));
}

module.exports = {
  round2,
  dayStart,
  dayEnd,
  balanceLabelFields,
  getPartyBalanceMap,
  buildMergedPartyLedger,
  generateLedgerExcel,
  generateLedgerPdf,
};
