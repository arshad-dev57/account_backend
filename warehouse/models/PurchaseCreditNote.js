const prisma = require('../../prisma/client');
const BalanceCalculator = require('../../utils/balanceCalculator');
const { getOrCreateApAccount } = require('../../utils/apAccountHelper');
const { allocateNextNumber } = require('../../services/documentNumberingService');
const { resolveFiscalYearId } = require('../../utils/fiscalYearHelper');

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function creditStatus(applied, remaining) {
  if (remaining <= 0.01) return 'Applied';
  if (applied > 0.01) return 'Partially Applied';
  return 'Issued';
}

async function findOrCreatePurchaseReturnsAccount(tx, companyId, userId) {
  let account = await tx.chartOfAccount.findFirst({
    where: {
      companyId,
      isActive: true,
      OR: [
        { code: '5100' },
        { name: { equals: 'Purchase Returns', mode: 'insensitive' } },
        { name: { contains: 'Purchase Return', mode: 'insensitive' } },
      ],
    },
    orderBy: { code: 'asc' },
  });
  if (!account) {
    account = await tx.chartOfAccount.create({
      data: {
        code: '5100',
        name: 'Purchase Returns',
        type: 'Expense',
        parentAccount: 'Cost of Sales',
        openingBalance: 0,
        currentBalance: 0,
        description: 'Supplier credit notes / purchase returns & allowances',
        isActive: true,
        companyId,
        createdBy: userId,
      },
    });
  }
  return account;
}

async function applyCreditToInvoice(tx, invoice, amount) {
  const outstanding = round2(
    Number(invoice.outstanding) > 0
      ? invoice.outstanding
      : Math.max(0, Number(invoice.grandTotal || 0) - Number(invoice.paidAmount || 0))
  );
  const apply = round2(Math.min(amount, outstanding));
  if (apply <= 0) return 0;

  const newOutstanding = round2(Math.max(0, outstanding - apply));
  let invoiceStatus = invoice.invoiceStatus;
  let paymentStatus = invoice.paymentStatus;
  if (newOutstanding <= 0.01) {
    invoiceStatus = 'Paid';
    paymentStatus = 'Paid';
  } else {
    invoiceStatus = 'Partially Paid';
    paymentStatus = 'Partial';
  }

  await tx.purchaseInvoice.update({
    where: { id: invoice.id },
    data: { outstanding: newOutstanding, invoiceStatus, paymentStatus },
  });
  await tx.accountsPayable.updateMany({
    where: { invoiceId: invoice.id },
    data: {
      outstanding: newOutstanding,
      status: newOutstanding <= 0.01 ? 'Paid' : 'Current',
    },
  });
  return apply;
}

class PurchaseCreditNoteModel {
  static async create(data) {
    return prisma.$transaction(async (tx) => {
      const amount = round2(data.amount);
      if (amount <= 0) throw new Error('Credit amount must be greater than zero');

      const supplier = await tx.supplier.findFirst({
        where: { id: data.supplierId, companyId: data.companyId },
      });
      if (!supplier) throw new Error('Supplier not found');

      let invoice = null;
      if (data.purchaseInvoiceId) {
        invoice = await tx.purchaseInvoice.findFirst({
          where: {
            id: data.purchaseInvoiceId,
            supplierId: data.supplierId,
            companyId: data.companyId,
            isActive: true,
            isDeleted: false,
          },
        });
        if (!invoice) throw new Error('Purchase invoice not found for this supplier');
        if (String(invoice.invoiceStatus).toLowerCase() === 'cancelled') {
          throw new Error('Cannot apply credit to a cancelled invoice');
        }
        if (String(invoice.invoiceStatus).toLowerCase() === 'draft') {
          throw new Error('Post the purchase invoice before issuing a credit note');
        }
      }

      const creditNumber = await allocateNextNumber(data.companyId, 'purchase-credit-note', {
        tx,
        manualNumber: data.creditNumber || null,
      });
      const creditDate = data.creditDate ? new Date(data.creditDate) : new Date();
      const fiscalYearId =
        data.fiscalYearId ||
        (await resolveFiscalYearId(data.createdBy, creditDate));

      const apAccount = await getOrCreateApAccount(data.createdBy, data.companyId, tx);
      const returnsAccount = await findOrCreatePurchaseReturnsAccount(
        tx,
        data.companyId,
        data.createdBy
      );

      const entryNumber = `JE-PCN-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
      const journalEntry = await tx.journalEntry.create({
        data: {
          entryNumber,
          date: creditDate,
          description: `Purchase credit note ${creditNumber} — ${supplier.name}`,
          reference: creditNumber,
          status: 'Posted',
          createdBy: data.createdBy,
          postedBy: data.createdBy,
          postedAt: new Date(),
          companyId: data.companyId,
          fiscalYearId,
          lines: {
            create: [
              {
                accountId: apAccount.id,
                accountName: apAccount.name,
                accountCode: apAccount.code,
                debit: amount,
                credit: 0,
              },
              {
                accountId: returnsAccount.id,
                accountName: returnsAccount.name,
                accountCode: returnsAccount.code,
                debit: 0,
                credit: amount,
              },
            ],
          },
        },
        include: { lines: true },
      });
      await BalanceCalculator.applyJournalLines(tx, journalEntry.lines);

      let appliedAmount = 0;
      if (invoice && data.applyToInvoice !== false) {
        appliedAmount = await applyCreditToInvoice(tx, invoice, amount);
      }
      const remainingAmount = round2(amount - appliedAmount);

      const note = await tx.purchaseCreditNote.create({
        data: {
          creditNumber,
          creditDate,
          supplierId: supplier.id,
          supplierName: supplier.name,
          purchaseInvoiceId: invoice?.id || null,
          purchaseInvoiceNumber: invoice?.invoiceNumber || null,
          reasonType: data.reasonType || 'Price Adjustment',
          reason: data.reason || '',
          amount,
          appliedAmount,
          remainingAmount,
          status: creditStatus(appliedAmount, remainingAmount),
          notes: data.notes || null,
          journalEntryId: journalEntry.id,
          createdBy: data.createdBy,
          companyId: data.companyId,
          fiscalYearId,
          applications:
            appliedAmount > 0 && invoice
              ? {
                  create: {
                    purchaseInvoiceId: invoice.id,
                    amount: appliedAmount,
                    appliedBy: data.createdBy,
                  },
                }
              : undefined,
        },
        include: {
          applications: true,
          purchaseInvoice: { select: { id: true, invoiceNumber: true, outstanding: true } },
        },
      });

      return note;
    });
  }

  static async apply(id, invoiceId, amount, userId, companyId) {
    return prisma.$transaction(async (tx) => {
      const note = await tx.purchaseCreditNote.findFirst({
        where: { id, companyId, isActive: true, isDeleted: false },
      });
      if (!note) throw new Error('Credit note not found');
      if (note.status === 'Cancelled') throw new Error('Credit note is cancelled');
      if (round2(note.remainingAmount) <= 0) throw new Error('No remaining credit to apply');

      const invoice = await tx.purchaseInvoice.findFirst({
        where: {
          id: invoiceId,
          supplierId: note.supplierId,
          companyId,
          isActive: true,
          isDeleted: false,
        },
      });
      if (!invoice) throw new Error('Invoice not found for this supplier');

      const requested = amount != null ? round2(amount) : round2(note.remainingAmount);
      const applied = await applyCreditToInvoice(
        tx,
        invoice,
        Math.min(requested, round2(note.remainingAmount))
      );
      if (applied <= 0) throw new Error('Invoice has no outstanding amount');

      await tx.purchaseCreditNoteApplication.create({
        data: {
          creditNoteId: note.id,
          purchaseInvoiceId: invoice.id,
          amount: applied,
          appliedBy: userId,
        },
      });

      const appliedAmount = round2(note.appliedAmount + applied);
      const remainingAmount = round2(note.remainingAmount - applied);
      return tx.purchaseCreditNote.update({
        where: { id: note.id },
        data: {
          appliedAmount,
          remainingAmount,
          status: creditStatus(appliedAmount, remainingAmount),
          updatedBy: userId,
          purchaseInvoiceId: note.purchaseInvoiceId || invoice.id,
          purchaseInvoiceNumber: note.purchaseInvoiceNumber || invoice.invoiceNumber,
        },
        include: { applications: true },
      });
    });
  }

  static async cancel(id, userId, companyId, reason = '') {
    return prisma.$transaction(async (tx) => {
      const note = await tx.purchaseCreditNote.findFirst({
        where: { id, companyId, isActive: true, isDeleted: false },
        include: { applications: true },
      });
      if (!note) throw new Error('Credit note not found');
      if (note.status === 'Cancelled') throw new Error('Credit note already cancelled');
      if (note.applications.length) {
        throw new Error('Cannot cancel a credit note that has been applied to invoices');
      }

      return tx.purchaseCreditNote.update({
        where: { id },
        data: {
          status: 'Cancelled',
          cancelledBy: userId,
          cancelledAt: new Date(),
          updatedBy: userId,
          notes: note.notes
            ? `${note.notes}\nCancelled: ${reason}`
            : `Cancelled: ${reason}`,
        },
      });
    });
  }

  static async findAll(filter, { skip = 0, take = 20, orderBy = { creditDate: 'desc' } } = {}) {
    return prisma.purchaseCreditNote.findMany({
      where: { isActive: true, isDeleted: false, ...filter },
      include: {
        applications: true,
        purchaseInvoice: { select: { id: true, invoiceNumber: true, outstanding: true } },
      },
      skip,
      take,
      orderBy,
    });
  }

  static async count(filter = {}) {
    return prisma.purchaseCreditNote.count({
      where: { isActive: true, isDeleted: false, ...filter },
    });
  }

  static async findById(id, companyId) {
    return prisma.purchaseCreditNote.findFirst({
      where: { id, companyId, isActive: true, isDeleted: false },
      include: {
        applications: true,
        purchaseInvoice: {
          select: { id: true, invoiceNumber: true, outstanding: true, grandTotal: true },
        },
        supplier: { select: { id: true, name: true, email: true, phone: true } },
      },
    });
  }

  static async getStats(companyId) {
    const base = { companyId, isActive: true, isDeleted: false, status: { not: 'Cancelled' } };
    const [count, sums] = await Promise.all([
      prisma.purchaseCreditNote.count({ where: base }),
      prisma.purchaseCreditNote.aggregate({
        where: base,
        _sum: { amount: true, appliedAmount: true, remainingAmount: true },
      }),
    ]);
    return {
      total: count,
      amount: sums._sum.amount || 0,
      applied: sums._sum.appliedAmount || 0,
      remaining: sums._sum.remainingAmount || 0,
    };
  }
}

module.exports = PurchaseCreditNoteModel;
