
const prisma = require('../../prisma/client');
const BalanceCalculator = require('../../utils/balanceCalculator');
const { getOrCreateApAccount } = require('../../utils/apAccountHelper');
const { resolveFiscalYearId } = require('../../utils/fiscalYearHelper');

const STOCK_IN_REASONS = {
  opening_stock: {
    label: 'Opening Stock',
    requiresAccounting: true,
    requiresSupplier: false,
    requiresBankAccount: false,
  },
  owner_contribution: {
    label: 'Owner Contribution',
    requiresAccounting: true,
    requiresSupplier: false,
    requiresBankAccount: false,
  },
  supplier_credit: {
    label: 'Supplier Credit (Pay Later)',
    requiresAccounting: true,
    requiresSupplier: true,
    requiresBankAccount: false,
  },
  cash_purchase: {
    label: 'Cash / Bank Purchase',
    requiresAccounting: true,
    requiresSupplier: false,
    requiresBankAccount: true,
  },
  free_sample: {
    label: 'Free / Sample / Gift',
    requiresAccounting: true,
    requiresSupplier: false,
    requiresBankAccount: false,
  },
  physical_adjustment_in: {
    label: 'Physical Count Adjustment (+)',
    requiresAccounting: true,
    requiresSupplier: false,
    requiresBankAccount: false,
  },
  transfer_in: {
    label: 'Transfer In (No Accounting)',
    requiresAccounting: false,
    requiresSupplier: false,
    requiresBankAccount: false,
  },
  // Manufacturing — hidden from warehouse Stock In reason dropdown
  production_receipt: {
    label: 'Production Receipt',
    requiresAccounting: true,
    requiresSupplier: false,
    requiresBankAccount: false,
    uiHidden: true,
    debitRole: 'finished_goods',
    creditRole: 'wip',
  },
  production_issue_return: {
    label: 'Production Issue Return',
    requiresAccounting: true,
    requiresSupplier: false,
    requiresBankAccount: false,
    uiHidden: true,
    debitRole: 'raw_materials',
    creditRole: 'wip',
  },
};

const STOCK_OUT_REASONS = {
  damage_expiry: { label: 'Damage / Expiry / Write-off' },
  sample_gift: { label: 'Sample / Gift / Promotion' },
  physical_adjustment_out: { label: 'Physical Count Adjustment (-)' },
  internal_use: { label: 'Internal / Office Use' },
  // Manufacturing — hidden from warehouse Stock Out reason dropdown
  production_issue: {
    label: 'Production Issue',
    uiHidden: true,
    debitRole: 'wip',
    creditRole: 'raw_materials',
  },
  production_receipt_return: {
    label: 'Production Receipt Return',
    uiHidden: true,
    debitRole: 'wip',
    creditRole: 'finished_goods',
  },
};

function listStockReasons() {
  return {
    stockIn: Object.entries(STOCK_IN_REASONS)
      .filter(([, meta]) => !meta.uiHidden)
      .map(([key, meta]) => ({
        value: key,
        ...meta,
      })),
    stockOut: Object.entries(STOCK_OUT_REASONS)
      .filter(([, meta]) => !meta.uiHidden)
      .map(([key, meta]) => ({
        value: key,
        ...meta,
      })),
  };
}


function validateStockInReason(reasonKey) {
  const meta = STOCK_IN_REASONS[reasonKey];
  if (!meta) {
    const err = new Error(
      `Invalid stock source reason. Allowed: ${Object.keys(STOCK_IN_REASONS).join(', ')}`
    );
    err.statusCode = 400;
    throw err;
  }
  return meta;
}

function validateStockOutReason(reasonKey) {
  const meta = STOCK_OUT_REASONS[reasonKey];
  if (!meta) {
    const err = new Error(
      `Invalid stock out reason. Allowed: ${Object.keys(STOCK_OUT_REASONS).join(', ')}`
    );
    err.statusCode = 400;
    throw err;
  }
  return meta;
}

function scoreInventoryCandidate(account) {
  if (!account) return -Infinity;
  const code = String(account.code || '').trim();
  const name = String(account.name || '').toLowerCase();
  if (/prepaid/.test(name)) return -100;
  if (code === '1200') return 100;
  if (
    (/inventory/.test(name) || /\bstock\b/.test(name) || /raw material/.test(name)) &&
    code !== '1300'
  ) {
    return 80;
  }
  // Only accept 1300 if explicitly named as inventory (legacy mis-seed), never Prepaid
  if (code === '1300' && /inventory|stock/.test(name) && !/prepaid/.test(name)) {
    return 40;
  }
  if (code === '1300') return -50;
  if (/inventory/.test(name) || /\bstock\b/.test(name) || /raw material/.test(name)) {
    return 70;
  }
  return 0;
}

function preferInventoryAccount(candidates = []) {
  const ranked = [...candidates].sort(
    (a, b) => scoreInventoryCandidate(b) - scoreInventoryCandidate(a)
  );
  const best = ranked[0];
  if (best && scoreInventoryCandidate(best) > 0) return best;
  return null;
}

async function findOrCreateInventoryAccount(tx, companyId, userId) {
  const candidates = await tx.chartOfAccount.findMany({
    where: {
      companyId,
      isActive: true,
      OR: [
        { code: '1200' },
        { code: '1300' },
        { name: { contains: 'Inventory', mode: 'insensitive' } },
        { name: { contains: 'Stock', mode: 'insensitive' } },
        { name: { contains: 'Raw Material', mode: 'insensitive' } },
      ],
    },
  });

  let account = preferInventoryAccount(candidates);
  if (account) return account;

  account = await tx.chartOfAccount.create({
    data: {
      code: '1200',
      name: 'Inventory',
      type: 'Asset',
      parentAccount: 'Current Assets',
      openingBalance: 0,
      currentBalance: 0,
      balanceType: 'Debit',
      description: 'Inventory — auto-created for stock / COGS postings',
      isActive: true,
      createdBy: userId || 'SYSTEM',
      companyId,
    },
  });
  return account;
}

const INVENTORY_ROLE_SPECS = {
  inventory: {
    code: '1200',
    name: 'Inventory',
    nameMatchers: ['Inventory', 'Stock'],
  },
  raw_materials: {
    code: '1210',
    name: 'Raw Materials',
    nameMatchers: ['Raw Materials', 'Raw Material'],
  },
  wip: {
    code: '1220',
    name: 'Work in Progress',
    nameMatchers: ['Work in Progress', 'Work-in-Progress', 'WIP'],
  },
  finished_goods: {
    code: '1230',
    name: 'Finished Goods',
    nameMatchers: ['Finished Goods', 'Finished Good'],
  },
};

async function findOrCreateInventoryRoleAccount(tx, companyId, userId, role) {
  const key = role && INVENTORY_ROLE_SPECS[role] ? role : 'inventory';
  if (key === 'inventory') return findOrCreateInventoryAccount(tx, companyId, userId);

  const spec = INVENTORY_ROLE_SPECS[key];
  let account = await tx.chartOfAccount.findFirst({
    where: { companyId, isActive: true, code: spec.code },
  });
  if (account) return account;

  for (const matcher of spec.nameMatchers) {
    account = await tx.chartOfAccount.findFirst({
      where: {
        companyId,
        isActive: true,
        name: { equals: matcher, mode: 'insensitive' },
      },
    });
    if (account) return account;
  }

  // Prefer parent Inventory (1200) when present; otherwise create standalone.
  return tx.chartOfAccount.create({
    data: {
      code: spec.code,
      name: spec.name,
      type: 'Asset',
      parentAccount: 'Current Assets',
      openingBalance: 0,
      currentBalance: 0,
      balanceType: 'Debit',
      description: `${spec.name} — auto-created for manufacturing stock postings`,
      isActive: true,
      createdBy: userId || 'SYSTEM',
      companyId,
    },
  });
}

async function findOrCreateEquityAccount(tx, companyId, userId, preferCode) {
  const code = preferCode || '3010';
  const wantOpeningEquity = code === '3010';

  // Resolve by preferred code first so Owner's Capital is never accidentally used
  // as the opening-balance clearing account.
  let account = await tx.chartOfAccount.findFirst({
    where: { companyId, isActive: true, code },
  });

  if (!account && wantOpeningEquity) {
    account = await tx.chartOfAccount.findFirst({
      where: {
        companyId,
        isActive: true,
        name: { equals: 'Opening Balance Equity', mode: 'insensitive' },
      },
    });
  }

  if (!account && code === '3001') {
    account = await tx.chartOfAccount.findFirst({
      where: {
        companyId,
        isActive: true,
        OR: [
          { name: { equals: "Owner's Capital", mode: 'insensitive' } },
          { name: { contains: 'Owner Capital', mode: 'insensitive' } },
        ],
      },
    });
  }

  if (!account) {
    account = await tx.chartOfAccount.create({
      data: {
        code,
        name: wantOpeningEquity ? 'Opening Balance Equity' : "Owner's Capital",
        type: 'Equity',
        parentAccount: 'Equity',
        openingBalance: 0,
        currentBalance: 0,
        balanceType: 'Credit',
        description: wantOpeningEquity
          ? 'Opening balance equity — stock movements'
          : 'Owner capital / equity contributions',
        isActive: true,
        createdBy: userId || 'SYSTEM',
        companyId,
      },
    });
  }
  return account;
}

async function findOrCreateExpenseAccount(tx, companyId, userId, name, code) {
  let account = await tx.chartOfAccount.findFirst({
    where: {
      companyId,
      isActive: true,
      OR: [{ code }, { name: { contains: name, mode: 'insensitive' } }],
    },
  });
  if (!account) {
    account = await tx.chartOfAccount.create({
      data: {
        code,
        name,
        type: 'Expense',
        parentAccount: 'Operating Expenses',
        openingBalance: 0,
        currentBalance: 0,
        balanceType: 'Debit',
        description: `${name} — auto-created for stock out`,
        isActive: true,
        createdBy: userId || 'SYSTEM',
        companyId,
      },
    });
  }
  return account;
}

async function findOrCreateOtherIncomeAccount(tx, companyId, userId) {
  let account = await tx.chartOfAccount.findFirst({
    where: {
      companyId,
      isActive: true,
      OR: [
        { code: '4900' },
        { name: { contains: 'Other Income', mode: 'insensitive' } },
      ],
    },
  });
  if (!account) {
    account = await tx.chartOfAccount.create({
      data: {
        code: '4900',
        name: 'Other Income',
        type: 'Revenue',
        parentAccount: 'Other Income',
        openingBalance: 0,
        currentBalance: 0,
        balanceType: 'Credit',
        isActive: true,
        createdBy: userId || 'SYSTEM',
        companyId,
      },
    });
  }
  return account;
}

async function resolveCreditAccount(tx, reasonKey, ctx) {
  const { companyId, userId, supplierId, bankAccountId } = ctx;

  switch (reasonKey) {
    case 'opening_stock':
      return findOrCreateEquityAccount(tx, companyId, userId, '3010');
    case 'owner_contribution':
      return findOrCreateEquityAccount(tx, companyId, userId, '3001');
    case 'supplier_credit': {
      if (!supplierId) {
        const err = new Error('Supplier is required for Supplier Credit stock in');
        err.statusCode = 400;
        throw err;
      }
      return getOrCreateApAccount(userId, companyId, tx);
    }
    case 'cash_purchase': {
      if (!bankAccountId) {
        const err = new Error('Bank account is required for Cash / Bank Purchase');
        err.statusCode = 400;
        throw err;
      }
      const bank = await tx.bankAccount.findFirst({
        where: { id: bankAccountId, companyId },
        include: { chartOfAccount: true },
      });
      if (!bank?.chartOfAccount) {
        const err = new Error('Bank account not found or not linked to chart of accounts');
        err.statusCode = 404;
        throw err;
      }
      return bank.chartOfAccount;
    }
    case 'free_sample':
      return findOrCreateOtherIncomeAccount(tx, companyId, userId);
    case 'physical_adjustment_in':
      return findOrCreateOtherIncomeAccount(tx, companyId, userId);
    case 'production_receipt':
    case 'production_issue_return': {
      const meta = STOCK_IN_REASONS[reasonKey];
      return findOrCreateInventoryRoleAccount(
        tx,
        companyId,
        userId,
        meta?.creditRole || 'wip'
      );
    }
    default:
      return null;
  }
}

async function resolveDebitAccountForStockOut(tx, reasonKey, companyId, userId) {
  switch (reasonKey) {
    case 'damage_expiry':
      return findOrCreateExpenseAccount(
        tx,
        companyId,
        userId,
        'Inventory Write-off',
        '5105'
      );
    case 'sample_gift':
      return findOrCreateExpenseAccount(
        tx,
        companyId,
        userId,
        'Promotional Expense',
        '5106'
      );
    case 'physical_adjustment_out':
      return findOrCreateExpenseAccount(
        tx,
        companyId,
        userId,
        'Inventory Adjustment Loss',
        '5107'
      );
    case 'internal_use':
      return findOrCreateExpenseAccount(
        tx,
        companyId,
        userId,
        'Internal Consumption',
        '5108'
      );
    case 'production_issue':
    case 'production_receipt_return': {
      const meta = STOCK_OUT_REASONS[reasonKey];
      return findOrCreateInventoryRoleAccount(
        tx,
        companyId,
        userId,
        meta?.debitRole || 'wip'
      );
    }
    default:
      return findOrCreateExpenseAccount(
        tx,
        companyId,
        userId,
        'Inventory Adjustment',
        '5100'
      );
  }
}

async function resolveCreditAccountForStockOut(tx, reasonKey, companyId, userId) {
  const meta = STOCK_OUT_REASONS[reasonKey];
  if (meta?.creditRole) {
    return findOrCreateInventoryRoleAccount(tx, companyId, userId, meta.creditRole);
  }
  return findOrCreateInventoryAccount(tx, companyId, userId);
}

async function createStockJournalEntry(tx, {
  companyId,
  userId,
  description,
  reference,
  debitAccount,
  creditAccount,
  amount,
  postingDate,
}) {
  const amt = Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
  if (amt <= 0) return null;

  const fiscalYearId = await resolveFiscalYearId(userId, postingDate || new Date());
  const year = (postingDate ? new Date(postingDate) : new Date()).getFullYear();
  const count = await tx.journalEntry.count({
    where: {
      companyId,
      entryNumber: { startsWith: `JE-${year}-` },
    },
  });
  const entryNumber = `JE-${year}-${String(count + 1).padStart(4, '0')}`;

  const journalEntry = await tx.journalEntry.create({
    data: {
      entryNumber,
      date: postingDate || new Date(),
      description,
      reference: String(reference || '').trim(),
      status: 'Posted',
      createdBy: userId,
      postedBy: userId,
      postedAt: new Date(),
      companyId,
      fiscalYearId,
      lines: {
        create: [
          {
            accountId: debitAccount.id,
            accountName: debitAccount.name,
            accountCode: debitAccount.code,
            debit: amt,
            credit: 0,
          },
          {
            accountId: creditAccount.id,
            accountName: creditAccount.name,
            accountCode: creditAccount.code,
            debit: 0,
            credit: amt,
          },
        ],
      },
    },
    include: { lines: true },
  });

  await BalanceCalculator.applyJournalLines(tx, journalEntry.lines);
  return journalEntry;
}

/**
 * Post GL for stock in. Returns journal entry or null (transfer_in).
 */
async function postStockInAccounting(tx, params) {
  const {
    reasonKey,
    companyId,
    userId,
    productName,
    quantity,
    unitCost,
    reference,
    supplierId,
    bankAccountId,
    movementId,
  } = params;

  const meta = validateStockInReason(reasonKey);
  if (!meta.requiresAccounting) return null;

  const amount = (Number(quantity) || 0) * (Number(unitCost) || 0);
  if (amount <= 0) return null;

  const debitAccount = await findOrCreateInventoryRoleAccount(
    tx,
    companyId,
    userId,
    meta.debitRole || 'inventory'
  );
  const creditAccount = await resolveCreditAccount(tx, reasonKey, {
    companyId,
    userId,
    supplierId,
    bankAccountId,
  });

  if (!creditAccount) return null;

  // Prefer business reference (WO / invoice). Keep movement id in description only.
  const jeRef = String(reference || '').trim();
  const moveTag = movementId ? ` [SM:${String(movementId).slice(0, 8)}]` : '';

  return createStockJournalEntry(tx, {
    companyId,
    userId,
    description: `Stock In (${meta.label}) — ${productName} × ${quantity} @ ${unitCost}${moveTag}`,
    reference: jeRef,
    debitAccount,
    creditAccount,
    amount,
  });
}

/**
 * Post GL for stock out.
 */
async function postStockOutAccounting(tx, params) {
  const {
    reasonKey,
    companyId,
    userId,
    productName,
    quantity,
    unitCost,
    reference,
    movementId,
  } = params;

  const meta = validateStockOutReason(reasonKey);
  const amount = (Number(quantity) || 0) * (Number(unitCost) || 0);
  if (amount <= 0) return null;

  const debitAccount = await resolveDebitAccountForStockOut(
    tx,
    reasonKey,
    companyId,
    userId
  );
  const creditAccount = await resolveCreditAccountForStockOut(
    tx,
    reasonKey,
    companyId,
    userId
  );

  const jeRef = String(reference || '').trim();
  const moveTag = movementId ? ` [SM:${String(movementId).slice(0, 8)}]` : '';

  return createStockJournalEntry(tx, {
    companyId,
    userId,
    description: `Stock Out (${meta.label}) — ${productName} × ${quantity} @ ${unitCost}${moveTag}`,
    reference: jeRef,
    debitAccount,
    creditAccount,
    amount,
  });
}

/**
 * Creates an AP subledger bill for supplier-credit stock in.
 * GL is already posted (Dr Inventory / Cr AP) — no duplicate journal entry.
 */
async function createStockCreditPayableBill(tx, params) {
  const {
    companyId,
    userId,
    supplierId,
    supplierName,
    productName,
    quantity,
    unitCost,
    amount,
    movementId,
    reference,
  } = params;

  if (!supplierId || amount <= 0) return null;

  const supplier = await tx.supplier.findFirst({
    where: { id: supplierId, companyId },
    select: { id: true, name: true },
  });
  if (!supplier) return null;

  const billNumber = `AP-SM-${String(movementId).replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  const existing = await tx.bill.findFirst({
    where: { billNumber, companyId },
  });
  if (existing) return existing;

  const dueDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const lineAmount = Number(amount) || quantity * unitCost;
  const items = [
    {
      description: `Stock In (Supplier Credit): ${productName} × ${quantity} @ ${unitCost}`,
      quantity: Number(quantity) || 1,
      unitPrice: Number(unitCost) || lineAmount,
      amount: lineAmount,
      taxRate: 0,
      taxAmount: 0,
    },
  ];

  return tx.bill.create({
    data: {
      billNumber,
      vendorId: supplier.id,
      vendorName: supplierName || supplier.name,
      date: new Date(),
      dueDate,
      items,
      subtotal: lineAmount,
      taxTotal: 0,
      discount: 0,
      totalAmount: lineAmount,
      paidAmount: 0,
      outstanding: lineAmount,
      status: 'Unpaid',
      notes: `Auto from Stock Movement. GL posted (Dr Inventory / Cr AP). Ref: ${reference || movementId}`,
      posted: true,
      postedAt: new Date(),
      createdBy: userId,
      companyId,
    },
  });
}

module.exports = {
  STOCK_IN_REASONS,
  STOCK_OUT_REASONS,
  listStockReasons,
  validateStockInReason,
  validateStockOutReason,
  postStockInAccounting,
  postStockOutAccounting,
  createStockJournalEntry,
  createStockCreditPayableBill,
  findOrCreateInventoryAccount,
  findOrCreateInventoryRoleAccount,
  preferInventoryAccount,
  scoreInventoryCandidate,
  findOrCreateEquityAccount,
};
