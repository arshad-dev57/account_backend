const prisma = require('../prisma/client');
const SalesInvoice = require('../warehouse/models/SalesInvoice');
const BalanceCalculator = require('../utils/balanceCalculator');
const { resolveFiscalYearId } = require('../utils/fiscalYearHelper');
const { fiscalYearGuard } = require('../middleware/fiscalYearMiddleware');

const OPENING_SKU = 'OPENING-RECEIVABLE';
const OPENING_MARKER = 'CUST-OPENING:';

function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function openingNotes(customerId) {
  return `OPENING-BALANCE ${OPENING_MARKER}${customerId}`;
}

async function generateUniqueCustomerNumber(maxAttempts = 5) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const lastCustomer = await prisma.customer.findFirst({
      where: { customerNumber: { startsWith: 'CUST-' } },
      orderBy: { customerNumber: 'desc' },
      select: { customerNumber: true },
    });

    let nextNumber = 1;
    if (lastCustomer?.customerNumber) {
      const lastNum = parseInt(String(lastCustomer.customerNumber).replace(/^CUST-/i, ''), 10);
      if (Number.isFinite(lastNum) && lastNum > 0) {
        nextNumber = lastNum + 1 + attempt;
      }
    } else {
      nextNumber = 1 + attempt;
    }

    const customerNumber = `CUST-${String(nextNumber).padStart(5, '0')}`;
    const exists = await prisma.customer.findFirst({
      where: { customerNumber },
      select: { id: true },
    });
    if (!exists) return customerNumber;
  }

  return `CUST-${Date.now().toString().slice(-8)}`;
}

async function getOrCreateOpeningProduct(companyId, userId) {
  const existing = await prisma.product.findFirst({
    where: { companyId, sku: OPENING_SKU, isActive: true },
  });
  if (existing) return existing;

  return prisma.product.create({
    data: {
      name: 'Opening Receivable',
      sku: OPENING_SKU,
      description: 'System item used for customer opening receivables',
      productType: 'Service',
      itemType: 'READY_ITEM',
      showInPos: false,
      trackInventory: false,
      costPrice: 0,
      sellingPrice: 0,
      createdBy: userId,
      companyId,
      isActive: true,
    },
  });
}

async function findOpeningInvoice(companyId, customerId) {
  return prisma.salesInvoice.findFirst({
    where: {
      companyId,
      customerId,
      isDeleted: false,
      invoiceStatus: { not: 'Cancelled' },
      notes: { contains: `${OPENING_MARKER}${customerId}` },
    },
    include: {
      items: true,
      accountsReceivable: true,
      journalEntry: { include: { lines: true } },
      invoicePayments: {
        where: { payment: { isActive: true, isDeleted: false, status: 'Completed' } },
        select: { amountPaid: true },
      },
    },
    orderBy: { createdAt: 'desc' },
  });
}

function paidAmountOf(invoice) {
  if (!invoice) return 0;
  const paidFromPayments = (invoice.invoicePayments || []).reduce(
    (sum, row) => sum + (Number(row.amountPaid) || 0),
    0
  );
  return Math.max(Number(invoice.paidAmount) || 0, paidFromPayments);
}

async function getOpeningReceivableAmount(companyId, customerId) {
  const invoice = await findOpeningInvoice(companyId, customerId);
  if (!invoice) return 0;
  return roundMoney(invoice.grandTotal);
}

async function reversePostedInvoice(tx, invoice, userId) {
  if (!invoice?.journalEntry?.lines?.length) return;
  const reverseEntry = await tx.journalEntry.create({
    data: {
      entryNumber: `REV-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      date: new Date(),
      description: `Receivable adjustment reversal of invoice #${invoice.invoiceNumber}`,
      reference: `${invoice.invoiceNumber}-ADJ-${Date.now()}`,
      status: 'Posted',
      type: 'Reversal',
      createdBy: userId,
      postedBy: userId,
      postedAt: new Date(),
      companyId: invoice.companyId,
      fiscalYearId: invoice.fiscalYearId,
      lines: {
        create: invoice.journalEntry.lines.map((line) => ({
          accountId: line.accountId,
          accountName: line.accountName,
          accountCode: line.accountCode,
          debit: line.credit,
          credit: line.debit,
        })),
      },
    },
    include: { lines: true },
  });
  await BalanceCalculator.applyJournalLines(tx, reverseEntry.lines);
}

async function setCustomerOpeningReceivable({ companyId, userId, customer, amount }) {
  const nextAmount = roundMoney(amount);
  if (nextAmount < 0) {
    const err = new Error('Receivable amount cannot be negative');
    err.statusCode = 400;
    throw err;
  }

  const existing = await findOpeningInvoice(companyId, customer.id);
  const paid = paidAmountOf(existing);
  if (nextAmount + 0.0001 < paid) {
    const err = new Error(`Receivable cannot be less than amount already received (${paid.toFixed(2)})`);
    err.statusCode = 400;
    throw err;
  }

  if (!existing && nextAmount <= 0) {
    return { amount: 0, invoiceId: null };
  }

  const postingDate = new Date();
  await fiscalYearGuard(userId, postingDate);
  const fiscalYearId = await resolveFiscalYearId(userId, postingDate);

  if (!existing) {
    const product = await getOrCreateOpeningProduct(companyId, userId);
    const invoice = await SalesInvoice.createManual({
      customerId: customer.id,
      customerName: customer.name,
      customerEmail: customer.email,
      customerPhone: customer.phone,
      items: [
        {
          productId: product.id,
          productName: product.name,
          sku: product.sku,
          quantity: 1,
          unitPrice: nextAmount,
          discount: 0,
          taxRate: 0,
        },
      ],
      dueDate: new Date(postingDate.getTime() + 30 * 24 * 60 * 60 * 1000),
      invoiceDate: postingDate,
      paymentTerms: customer.creditTerms || 'Net 30',
      notes: openingNotes(customer.id),
      userId,
      createdBy: userId,
      fiscalYearId,
      companyId,
      isOpeningBalance: true,
      invoiceType: 'Manual',
    });
    await SalesInvoice.postInvoice(invoice.id, userId);
    return { amount: nextAmount, invoiceId: invoice.id };
  }

  if (nextAmount <= 0 && paid <= 0) {
    if (existing.invoiceStatus === 'Posted' || existing.journalEntryId) {
      await SalesInvoice.cancelInvoice(existing.id, userId, 'Opening receivable cleared');
    } else {
      await prisma.salesInvoice.update({
        where: { id: existing.id },
        data: { invoiceStatus: 'Cancelled', cancelledAt: new Date(), updatedBy: userId },
      });
    }
    return { amount: 0, invoiceId: existing.id };
  }

  if (Math.abs(roundMoney(existing.grandTotal) - nextAmount) < 0.001) {
    if (!existing.journalEntryId) {
      await SalesInvoice.postInvoice(existing.id, userId);
    }
    return { amount: nextAmount, invoiceId: existing.id };
  }

  await prisma.$transaction(async (tx) => {
    const fresh = await tx.salesInvoice.findUnique({
      where: { id: existing.id },
      include: {
        items: true,
        accountsReceivable: true,
        journalEntry: { include: { lines: true } },
      },
    });
    if (!fresh) throw new Error('Opening receivable invoice not found');

    if (fresh.journalEntryId) {
      await reversePostedInvoice(tx, fresh, userId);
      if (fresh.customerId) {
        await tx.customer.update({
          where: { id: fresh.customerId },
          data: { outstandingBalance: { decrement: Number(fresh.grandTotal) || 0 } },
        });
      }
    }

    const outstanding = Math.max(0, nextAmount - paid);
    await tx.salesInvoice.update({
      where: { id: fresh.id },
      data: {
        subtotal: nextAmount,
        grandTotal: nextAmount,
        outstanding,
        paymentStatus: outstanding <= 0 ? 'Paid' : paid > 0 ? 'Partial' : 'Unpaid',
        invoiceStatus: 'Draft',
        journalEntryId: null,
        updatedBy: userId,
      },
    });

    if (fresh.items?.[0]) {
      await tx.salesInvoiceItem.update({
        where: { id: fresh.items[0].id },
        data: { unitPrice: nextAmount, lineTotal: nextAmount },
      });
    }

    const arRow = Array.isArray(fresh.accountsReceivable)
      ? fresh.accountsReceivable[0]
      : fresh.accountsReceivable;
    if (arRow) {
      await tx.accountsReceivable.update({
        where: { id: arRow.id },
        data: {
          amount: nextAmount,
          outstanding,
          paidAmount: paid,
          status: outstanding <= 0 ? 'Paid' : 'Current',
        },
      });
    }
  });

  await SalesInvoice.postInvoice(existing.id, userId);
  return { amount: nextAmount, invoiceId: existing.id };
}

async function attachOpeningReceivable(customer, companyId) {
  if (!customer) return customer;
  const openingReceivable = await getOpeningReceivableAmount(companyId || customer.companyId, customer.id);
  return {
    ...customer,
    openingReceivable,
    receivableAmount: openingReceivable,
  };
}

async function getOpeningReceivableMap(companyId, customerIds) {
  const ids = (customerIds || []).filter(Boolean);
  const map = {};
  if (!companyId || ids.length === 0) return map;
  const invoices = await prisma.salesInvoice.findMany({
    where: {
      companyId,
      customerId: { in: ids },
      isDeleted: false,
      invoiceStatus: { not: 'Cancelled' },
      notes: { contains: OPENING_MARKER },
    },
    select: { customerId: true, grandTotal: true, notes: true },
  });
  for (const invoice of invoices) {
    if (String(invoice.notes || '').includes(`${OPENING_MARKER}${invoice.customerId}`)) {
      map[invoice.customerId] = roundMoney(invoice.grandTotal);
    }
  }
  return map;
}

async function attachOpeningReceivables(customers, companyId) {
  if (!Array.isArray(customers) || customers.length === 0) return customers || [];
  const map = await getOpeningReceivableMap(
    companyId,
    customers.map((customer) => customer.id)
  );
  return customers.map((customer) => {
    const openingReceivable = map[customer.id] || 0;
    return {
      ...customer,
      openingReceivable,
      receivableAmount: openingReceivable,
    };
  });
}

module.exports = {
  generateUniqueCustomerNumber,
  getOpeningReceivableAmount,
  getOpeningReceivableMap,
  setCustomerOpeningReceivable,
  attachOpeningReceivable,
  attachOpeningReceivables,
  roundMoney,
};
