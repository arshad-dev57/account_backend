// controllers/incomeController.js - COMPLETE FIXED VERSION WITH INCOME ACCOUNT

const IncomeModel = require('../models/Income');
const prisma = require('../prisma/client');
const { fiscalYearGuard } = require('../middleware/fiscalYearMiddleware');
const { resolveFiscalYearId } = require('../utils/fiscalYearHelper');
const { getOrCreateCashAccount } = require('../utils/cashAccountHelper');
const { pickRequestedLocationId } = require('../utils/locationAccessHelper');
const { withLocation } = require('../utils/accountingLocationHelper');
const { resolveLocationId } = require('../warehouse/services/locationService');

async function getIncomeAccountsForDropdown(userId, companyId) {
  let accounts = await prisma.chartOfAccount.findMany({
    where: {
      
      companyId: companyId,
      type: { in: ['Revenue', 'Income'] },
      isActive: true
    },
    select: {
      id: true,
      code: true,
      name: true,
      type: true
    },
    orderBy: {
      code: 'asc'
    }
  });

  if (accounts.length === 0) {
    const existingCode = await prisma.chartOfAccount.findFirst({
      where: { code: '4000' }
    });

    let newCode = '4000';
    if (existingCode) {
      let counter = 1;
      let codeExists = true;
      while (codeExists) {
        newCode = `400${counter}`;
        const existing = await prisma.chartOfAccount.findFirst({
          where: { code: newCode }
        });
        if (!existing) codeExists = false;
        counter++;
      }
    }

    const newAccount = await prisma.chartOfAccount.create({
      data: {
        code: newCode,
        name: 'Sales Revenue',
        type: 'Revenue',
        parentAccount: 'Operating Revenue',
        openingBalance: 0,
        currentBalance: 0,
        description: 'Default sales revenue account',
        taxCode: 'N/A',
        balanceType: 'Credit',
        isActive: true,
        createdBy: userId,
        companyId: companyId
      },
      select: {
        id: true,
        code: true,
        name: true,
        type: true
      }
    });

    accounts = [newAccount];
  }

  return accounts;
}

// ─── HELPER: Create journal entry for income ─────────────────────
async function reverseIncomeBalances(existing, companyId) {
  const amount = Number(existing.totalAmount) || 0;
  if (amount <= 0) return;

  if (existing.incomeAccountId) {
    await prisma.chartOfAccount.update({
      where: { id: existing.incomeAccountId },
      data: { currentBalance: { decrement: amount } }
    });
  }

  if (existing.bankAccountId) {
    const bankAccount = await prisma.bankAccount.findFirst({
      where: { id: existing.bankAccountId, companyId },
      include: { chartOfAccount: true }
    });
    if (bankAccount) {
      await prisma.bankAccount.update({
        where: { id: existing.bankAccountId },
        data: { currentBalance: { decrement: amount } }
      });
      if (bankAccount.chartOfAccountId) {
        await prisma.chartOfAccount.update({
          where: { id: bankAccount.chartOfAccountId },
          data: { currentBalance: { decrement: amount } }
        });
      }
    }
  } else {
    const { findCashAccount } = require('../utils/cashAccountHelper');
    const cashAccount = await findCashAccount(companyId);
    if (cashAccount) {
      await prisma.chartOfAccount.update({
        where: { id: cashAccount.id },
        data: { currentBalance: { decrement: amount } }
      });
    }
  }
}

async function applyIncomeBalances({
  incomeAccount,
  cashOrBankAccount,
  bankAccountId,
  bankAccountData,
  totalAmount
}) {
  const amount = Number(totalAmount) || 0;
  if (amount <= 0) return;

  if (bankAccountId && bankAccountData) {
    await prisma.bankAccount.update({
      where: { id: bankAccountId },
      data: { currentBalance: { increment: amount } }
    });
    if (bankAccountData.chartOfAccountId) {
      await prisma.chartOfAccount.update({
        where: { id: bankAccountData.chartOfAccountId },
        data: { currentBalance: { increment: amount } }
      });
    }
  } else if (cashOrBankAccount) {
    await prisma.chartOfAccount.update({
      where: { id: cashOrBankAccount.id },
      data: { currentBalance: { increment: amount } }
    });
  }

  await prisma.chartOfAccount.update({
    where: { id: incomeAccount.id },
    data: { currentBalance: { increment: amount } }
  });
}

async function reverseIncomeJournals(existing, userId, companyId) {
  const journals = await prisma.journalEntry.findMany({
    where: {
      companyId,
      status: 'Posted',
      OR: [
        { reference: existing.incomeNumber },
        { description: { contains: existing.incomeNumber } }
      ]
    },
    include: { lines: true }
  });

  for (const je of journals) {
    if (/^reversal of/i.test(je.description || '')) continue;
    await prisma.journalEntry.create({
      data: {
        entryNumber: `JE-${Date.now()}-${Math.floor(Math.random() * 999)}`,
        date: existing.date || new Date(),
        description: `Reversal of ${je.entryNumber} (${existing.incomeNumber})`,
        reference: existing.incomeNumber,
        status: 'Posted',
        createdBy: userId,
        postedBy: userId,
        postedAt: new Date(),
        companyId,
        lines: {
          create: je.lines.map((line) => ({
            accountId: line.accountId,
            accountName: line.accountName,
            accountCode: line.accountCode,
            debit: line.credit,
            credit: line.debit,
            isReconciled: false
          }))
        }
      }
    });
  }
}

async function createIncomeJournalEntry(userId, companyId, income, cashOrBankAccount, incomeAccount) {
  const entryNumber = `JE-${Date.now()}`;

  return await prisma.journalEntry.create({
    data: {
      entryNumber,
      date: income.date || new Date(),
      description: income.description || `${income.incomeType} - ${income.incomeNumber}`,
      reference: income.reference || income.incomeNumber,
      status: 'Posted',
      createdBy: userId,
      postedBy: userId,
      postedAt: new Date(),
      companyId: companyId,
      locationId: income.locationId || null,
      lines: {
        create: [
          {
            accountId: cashOrBankAccount.id,
            accountName: cashOrBankAccount.name,
            accountCode: cashOrBankAccount.code,
            debit: income.totalAmount,
            credit: 0,
            isReconciled: false
          },
          {
            accountId: incomeAccount.id,
            accountName: incomeAccount.name,
            accountCode: incomeAccount.code,
            debit: 0,
            credit: income.totalAmount,
            isReconciled: false
          }
        ]
      }
    }
  });
}

exports.getIncomeAccounts = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const accounts = await getIncomeAccountsForDropdown(userId, companyId);

    res.status(200).json({
      success: true,
      data: accounts
    });
  } catch (error) {
    console.error('❌ Get income accounts error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.createIncome = async (req, res) => {
  try {
    const {
      date,
      incomeType,
      incomeAccountId,  // ✅ NEW
      customerId,
      customerName: customerNameInput,
      items,
      amount,
      taxRate,
      description,
      reference,
      paymentMethod,
      bankAccountId
    } = req.body;

    const userId = req.user.id;

    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const postingDate = date ? new Date(date) : new Date();
    try {
      await fiscalYearGuard(userId, postingDate);
    } catch (err) {
      if (err.code === 'FISCAL_YEAR_CLOSED') {
        return res.status(400).json({ success: false, message: err.message });
      }
      throw err;
    }

    console.log("📦 Received income data:", JSON.stringify(req.body, null, 2));

    const resolvedLocationId = await resolveLocationId(
      prisma,
      companyId,
      pickRequestedLocationId(req),
      userId
    );

    if (!incomeAccountId) {
      return res.status(400).json({
        success: false,
        message: 'Please select an income account',
        suggestion: 'Select an income account from the dropdown'
      });
    }

    const incomeAccount = await prisma.chartOfAccount.findFirst({
      where: {
        id: incomeAccountId,
        companyId: companyId,
        type: { in: ['Revenue', 'Income'] },
        isActive: true
      }
    });

    if (!incomeAccount) {
      return res.status(400).json({
        success: false,
        message: 'Selected income account not found or is not active',
        suggestion: 'Please select a valid income account'
      });
    }

    console.log(`✅ Using income account: ${incomeAccount.name} (${incomeAccount.code})`);

    let cleanBankAccountId = null;
    const rawValue = bankAccountId !== null && bankAccountId !== undefined 
      ? String(bankAccountId).trim() 
      : '';

    if (rawValue && 
        rawValue !== 'null' && 
        rawValue !== 'NULL' && 
        rawValue !== 'undefined' &&
        rawValue !== '') {
      cleanBankAccountId = rawValue;
    }

    console.log(`🔍 Final cleanBankAccountId: "${cleanBankAccountId}"`);

    // ─── Validate Bank Transfer ──────────────────────────────────
    let finalPaymentMethod = paymentMethod || 'Cash';
    let finalBankAccountId = null;
    let bankAccountData = null;

    if (paymentMethod === 'Bank Transfer' || paymentMethod === 'Bank') {
      if (!cleanBankAccountId) {
        return res.status(400).json({
          success: false,
          message: 'Bank account is required for Bank Transfer. Please select a bank account.',
          suggestion: 'Please select a bank account from the dropdown before submitting.'
        });
      }

      finalBankAccountId = cleanBankAccountId;
      
      bankAccountData = await prisma.bankAccount.findFirst({
        where: {
          id: finalBankAccountId,
          companyId: companyId},
        include: {
          chartOfAccount: true
        }
      });

      if (!bankAccountData) {
        return res.status(400).json({
          success: false,
          message: 'Bank account not found or does not belong to you'
        });
      }
      
      console.log(`🏦 Bank account found: ${bankAccountData.accountName} (${bankAccountData.accountNumber})`);
      console.log(`   Current balance: ${bankAccountData.currentBalance}`);
      finalPaymentMethod = paymentMethod;
    } else {
      console.log('💵 Payment method is Cash, ignoring bankAccountId');
      finalPaymentMethod = 'Cash';
      finalBankAccountId = null;
    }

    // ─── Party (optional — standalone receipt, not invoice-linked) ──
    const resolvedCustomerId = customerId ? String(customerId) : null;
    let customerName = String(customerNameInput || '').trim();
    if (resolvedCustomerId) {
      const customer = await prisma.customer.findFirst({
        where: {
          id: resolvedCustomerId,
          companyId: companyId}
      });
      if (customer) {
        customerName = customer.name;
      }
    }

    // ─── Process items ──────────────────────────────────────────
    let finalItems = [];
    let finalAmount = 0;
    let subtotal = 0;
    let taxAmount = 0;
    let totalAmount = 0;

    const hasItems = items && items.length > 0;

    if (hasItems) {
      console.log("📊 Processing DETAILED income with items");
      finalItems = items.map(item => ({
        description: item.description,
        quantity: item.quantity || 1,
        unitPrice: item.unitPrice || 0,
        amount: (item.quantity || 1) * (item.unitPrice || 0)
      }));
      subtotal = finalItems.reduce((sum, item) => sum + (item.amount || 0), 0);
      taxAmount = subtotal * (taxRate || 0) / 100;
      totalAmount = subtotal + taxAmount;
      finalAmount = 0;
    } else {
      console.log("📊 Processing SIMPLE income with amount:", amount);
      finalAmount = amount || 0;
      subtotal = finalAmount;
      totalAmount = finalAmount;
      taxAmount = 0;
      finalItems = [];
    }

    console.log(`💰 Total Amount: ${totalAmount}`);

    // ─── Format date ──────────────────────────────────────────────
    let formattedDate = date ? new Date(date) : new Date();
    if (isNaN(formattedDate.getTime())) {
      formattedDate = new Date();
    }

    // ─── Create income record ──────────────────────────────────
    const fyId = await resolveFiscalYearId(userId, postingDate);
    const income = await IncomeModel.create({
      date: formattedDate,
      incomeType,
      incomeAccountId: incomeAccount.id,
      customerId: resolvedCustomerId,
      customerName,
      items: finalItems,
      amount: finalAmount,
      taxRate: taxRate || 0,
      description: description || '',
      reference: reference || '',
      paymentMethod: finalPaymentMethod,
      bankAccountId: finalBankAccountId,
      fiscalYearId: fyId,
      status: 'Posted',
      postedBy: userId,
      postedAt: new Date(),
      createdBy: userId,
      companyId: companyId,
      locationId: resolvedLocationId
    });

    console.log("✅ Income created successfully!");
    console.log("   ID:", income.id);
    console.log("   Number:", income.incomeNumber);
    console.log("   Total Amount:", income.totalAmount);

    // ─── Create journal entry using SELECTED income account ──
    let cashOrBankAccount;

    if (finalPaymentMethod === 'Cash' || !finalBankAccountId) {
      cashOrBankAccount = await getOrCreateCashAccount(userId, companyId);
      console.log('💵 Using Cash account');
    } else if (finalBankAccountId && bankAccountData) {
      cashOrBankAccount = bankAccountData.chartOfAccount;
      console.log(`🏦 Using Bank account: ${bankAccountData.accountName}`);
    } else {
      cashOrBankAccount = await getOrCreateCashAccount(userId, companyId);
      console.log('💵 Fallback: Using Cash account');
    }

    if (!cashOrBankAccount) {
      cashOrBankAccount = await getOrCreateCashAccount(userId, companyId);
    }

    console.log(`📒 Journal Entry - Debit: ${cashOrBankAccount.name}, Credit: ${incomeAccount.name}`);

    // ─── Create journal entry ──────────────────────────────────
    await createIncomeJournalEntry(userId, companyId, income, cashOrBankAccount, incomeAccount);

    // ─── Update bank/cash account balance ──────────────────────
    if (finalBankAccountId && bankAccountData) {
      const oldBalance = bankAccountData.currentBalance;
      const newBalance = oldBalance + totalAmount;
      
      console.log(`💰 Updating bank account balance: ${oldBalance} → ${newBalance}`);
      
      await prisma.bankAccount.update({
        where: { id: finalBankAccountId },
        data: { currentBalance: newBalance }
      });

      if (bankAccountData.chartOfAccountId) {
        await prisma.chartOfAccount.update({
          where: { id: bankAccountData.chartOfAccountId },
          data: { currentBalance: newBalance }
        });
      }
      
      console.log(`✅ Bank account balance updated successfully!`);
    } else if (cashOrBankAccount) {
      const oldBalance = cashOrBankAccount.currentBalance || 0;
      const newBalance = oldBalance + totalAmount;
      
      console.log(`💰 Updating cash account balance: ${oldBalance} → ${newBalance}`);
      
      await prisma.chartOfAccount.update({
        where: { id: cashOrBankAccount.id },
        data: { currentBalance: newBalance }
      });
      
      console.log(`✅ Cash account balance updated successfully!`);
    }

    // ─── ✅ Update income account balance (INCREASE) ────────────
    const oldIncomeBalance = incomeAccount.currentBalance || 0;
    const newIncomeBalance = oldIncomeBalance + totalAmount;
    
    await prisma.chartOfAccount.update({
      where: { id: incomeAccount.id },
      data: { currentBalance: newIncomeBalance }
    });
    
    console.log(`💰 Updated income account balance: ${oldIncomeBalance} → ${newIncomeBalance}`);

    res.status(201).json({
      success: true,
      data: income,
      incomeAccount: {
        id: incomeAccount.id,
        code: incomeAccount.code,
        name: incomeAccount.name
      },
      message: finalBankAccountId ? 'Income recorded and posted to ledger (Bank Transfer)' : 'Income recorded and posted to ledger (Cash)'
    });
  } catch (error) {
    console.error("🔥 ERROR in createIncome:", error);

    if (error.code === 'P2002') {
      return res.status(400).json({
        success: false,
        message: 'Duplicate entry. Please try again.'
      });
    }

    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


exports.getIncomes = async (req, res) => {
  try {
    const { incomeType, status, startDate, endDate, search, page = 1, limit = 10, locationId } = req.query;
    const userId = req.user.id;

    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const filter = { companyId: companyId, ...withLocation(locationId) };

    if (incomeType && incomeType !== 'All') {
      filter.incomeType = incomeType;
    }

    if (status && status !== 'All') {
      filter.status = status;
    }

    if (startDate && endDate) {
      filter.date = {
        gte: new Date(startDate),
        lte: new Date(endDate)
      };
    }

    if (search) {
      filter.OR = [
        { incomeNumber: { contains: search, mode: 'insensitive' } },
        { customerName: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } }
      ];
    }

    const pageNum = parseInt(page) || 1;
    const limitNum = parseInt(limit) || 10;
    const skip = (pageNum - 1) * limitNum;

    const [incomes, totalCount] = await Promise.all([
      IncomeModel.findAll(filter, { skip, take: limitNum, orderBy: { date: 'desc' } }),
      IncomeModel.count(filter)
    ]);

    const totalPages = Math.ceil(totalCount / limitNum);

    res.status(200).json({
      success: true,
      count: incomes.length,
      total: totalCount,
      page: pageNum,
      pages: totalPages,
      data: incomes
    });
  } catch (error) {
    console.error('❌ Get incomes error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// ============================================================
// @desc    Get single income
// @route   GET /api/income/:id
// @access  Private
// ============================================================
exports.getIncome = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const income = await prisma.income.findFirst({
      where: {
        id,
        companyId: companyId},
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true
          }
        },
        bankAccount: {
          select: {
            id: true,
            accountName: true,
            accountNumber: true,
            bankName: true
          }
        },
        incomeAccount: {
          select: {
            id: true,
            code: true,
            name: true,
            type: true
          }
        },
        creator: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true
          }
        },
        poster: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true
          }
        }
      }
    });

    if (!income) {
      return res.status(404).json({
        success: false,
        message: 'Income record not found'
      });
    }

    res.status(200).json({
      success: true,
      data: income
    });
  } catch (error) {
    console.error('❌ Get income error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.updateIncome = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const {
      date,
      incomeType,
      incomeAccountId,  // ✅ NEW
      customerId,
      customerName: customerNameInput,
      items,
      amount,
      taxRate,
      description,
      reference,
      paymentMethod,
      bankAccountId
    } = req.body;

    const existing = await prisma.income.findFirst({
      where: {
        id,
        companyId: companyId}
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Income record not found'
      });
    }

    if (existing.status === 'Cancelled') {
      return res.status(400).json({
        success: false,
        message: 'Cannot update a cancelled income'
      });
    }

    const newDate = req.body.date ? new Date(req.body.date) : existing.date;
    try {
      await fiscalYearGuard(userId, newDate, existing.date);
    } catch (err) {
      if (err.code === 'FISCAL_YEAR_CLOSED') {
        return res.status(400).json({ success: false, message: err.message });
      }
      throw err;
    }

    let resolvedCustomerId =
      customerId !== undefined ? (customerId ? String(customerId) : null) : existing.customerId;
    let customerName = existing.customerName || '';
    if (customerId !== undefined) {
      customerName = String(customerNameInput || '').trim();
      if (resolvedCustomerId) {
        const customer = await prisma.customer.findFirst({
          where: {
            id: resolvedCustomerId,
            companyId: companyId}
        });
        if (customer) {
          customerName = customer.name;
        }
      }
    } else if (customerNameInput !== undefined) {
      customerName = String(customerNameInput || '').trim();
    }

    const finalPaymentMethod = paymentMethod || existing.paymentMethod || 'Cash';
    const isCash = String(finalPaymentMethod).toLowerCase() === 'cash';

    let validBankAccountId = null;
    let bankAccountData = null;
    if (!isCash && bankAccountId && bankAccountId !== 'null' && bankAccountId !== 'NULL' && bankAccountId !== 'undefined') {
      bankAccountData = await prisma.bankAccount.findFirst({
        where: {
          id: bankAccountId,
          companyId: companyId},
        include: { chartOfAccount: true }
      });
      if (!bankAccountData) {
        return res.status(400).json({
          success: false,
          message: 'Bank account not found or does not belong to you'
        });
      }
      validBankAccountId = bankAccountId;
    }

    const nextIncomeAccountId = incomeAccountId || existing.incomeAccountId;
    const incomeAccount = await prisma.chartOfAccount.findFirst({
      where: {
        id: nextIncomeAccountId,
        companyId: companyId,
        type: { in: ['Revenue', 'Income'] }
      }
    });
    if (!incomeAccount) {
      return res.status(400).json({
        success: false,
        message: 'Selected income account not found'
      });
    }

    const wasPosted = existing.status === 'Posted';
    if (wasPosted) {
      await reverseIncomeJournals(existing, userId, companyId);
      await reverseIncomeBalances(existing, companyId);
    }

    const updateData = {
      date: date || existing.date,
      incomeType: incomeType || existing.incomeType,
      incomeAccountId: nextIncomeAccountId,
      customerId: resolvedCustomerId,
      customerName,
      description: description !== undefined ? description : existing.description,
      reference: reference !== undefined ? reference : existing.reference,
      paymentMethod: finalPaymentMethod,
      bankAccountId: validBankAccountId,
      taxRate: taxRate !== undefined ? taxRate : existing.taxRate
    };

    let finalItems = [];
    let finalAmount = 0;
    let subtotal = 0;
    let taxAmount = 0;
    let totalAmount = 0;

    const hasItems = items && items.length > 0;

    if (hasItems) {
      finalItems = items.map(item => ({
        description: item.description,
        quantity: item.quantity || 1,
        unitPrice: item.unitPrice || 0,
        amount: (item.quantity || 1) * (item.unitPrice || 0)
      }));
      subtotal = finalItems.reduce((sum, item) => sum + (item.amount || 0), 0);
      taxAmount = subtotal * (updateData.taxRate || 0) / 100;
      totalAmount = subtotal + taxAmount;
      finalAmount = 0;
      updateData.hasItems = true;
      updateData.items = finalItems;
      updateData.amount = finalAmount;
      updateData.subtotal = subtotal;
      updateData.taxAmount = taxAmount;
      updateData.totalAmount = totalAmount;
    } else if (amount !== undefined && amount > 0) {
      finalAmount = amount;
      subtotal = finalAmount;
      totalAmount = finalAmount;
      taxAmount = 0;
      finalItems = [];
      updateData.hasItems = false;
      updateData.items = finalItems;
      updateData.amount = finalAmount;
      updateData.subtotal = subtotal;
      updateData.taxAmount = taxAmount;
      updateData.totalAmount = totalAmount;
    }

    const updated = await IncomeModel.update(id, updateData);

    if (wasPosted) {
      let cashOrBankAccount;
      if (isCash || !validBankAccountId) {
        cashOrBankAccount = await getOrCreateCashAccount(userId, companyId);
      } else if (bankAccountData?.chartOfAccount) {
        cashOrBankAccount = bankAccountData.chartOfAccount;
      } else {
        cashOrBankAccount = await getOrCreateCashAccount(userId, companyId);
      }

      await createIncomeJournalEntry(
        userId,
        companyId,
        updated,
        cashOrBankAccount,
        incomeAccount
      );
      await applyIncomeBalances({
        incomeAccount,
        cashOrBankAccount,
        bankAccountId: validBankAccountId,
        bankAccountData,
        totalAmount: updated.totalAmount
      });
    }

    res.status(200).json({
      success: true,
      data: updated,
      message: 'Income updated. Ledger, cash/bank and reports now use the new amount.'
    });
  } catch (error) {
    console.error('❌ Update income error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// ============================================================
// @desc    Delete income
// @route   DELETE /api/income/:id
// @access  Private
// ============================================================
exports.deleteIncome = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const existing = await prisma.income.findFirst({
      where: {
        id,
        companyId: companyId}
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Income record not found'
      });
    }

    try {
      await fiscalYearGuard(userId, existing.date);
    } catch (err) {
      if (err.code === 'FISCAL_YEAR_CLOSED') {
        return res.status(400).json({ success: false, message: err.message });
      }
      throw err;
    }

    if (existing.status === 'Posted') {
      await reverseIncomeJournals(existing, userId, companyId);
      await reverseIncomeBalances(existing, companyId);
    }

    await IncomeModel.delete(id);

    res.status(200).json({
      success: true,
      message: 'Income record deleted successfully'
    });
  } catch (error) {
    console.error('❌ Delete income error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.getSummary = async (req, res) => {
  try {
    const { startDate, endDate, locationId, status, incomeType } = req.query;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;

    const baseFilter = { companyId, ...withLocation(locationId) };
    if (status && status !== 'All') {
      baseFilter.status = status;
    } else {
      baseFilter.status = { not: 'Cancelled' };
    }

    if (incomeType && incomeType !== 'All') {
      baseFilter.incomeType = incomeType;
    }

    if (startDate && endDate) {
      baseFilter.date = { gte: new Date(startDate), lte: new Date(endDate) };
    }

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfWeek = new Date(now);
    startOfWeek.setDate(now.getDate() - now.getDay());
    startOfWeek.setHours(0, 0, 0, 0);

    const [allIncomes, monthIncomes, weekIncomes, totalCount] = await Promise.all([
      prisma.income.findMany({ where: baseFilter, select: { totalAmount: true, taxAmount: true, incomeType: true } }),
      prisma.income.aggregate({ where: { ...baseFilter, date: { gte: startOfMonth } }, _sum: { totalAmount: true } }),
      prisma.income.aggregate({ where: { ...baseFilter, date: { gte: startOfWeek } }, _sum: { totalAmount: true } }),
      prisma.income.count({ where: baseFilter }),
    ]);

    const totalIncome = allIncomes.reduce((s, i) => s + (i.totalAmount || 0), 0);
    const totalTax = allIncomes.reduce((s, i) => s + (i.taxAmount || 0), 0);

    const byType = {};
    allIncomes.forEach(i => {
      const t = i.incomeType || 'Other';
      byType[t] = (byType[t] || 0) + (i.totalAmount || 0);
    });

    res.status(200).json({
      success: true,
      data: {
        totalIncome,
        totalTax,
        totalCount,
        thisMonth: monthIncomes._sum.totalAmount || 0,
        thisWeek: weekIncomes._sum.totalAmount || 0,
        byType
      }
    });
  } catch (error) {
    console.error('❌ Get income summary error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// @desc    Post income (Draft → Posted)
// @route   POST /api/income/:id/post
// @access  Private
// ============================================================
exports.postIncome = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const income = await prisma.income.findFirst({
      where: {
        id,
        companyId: companyId}
    });

    if (!income) {
      return res.status(404).json({
        success: false,
        message: 'Income record not found'
      });
    }

    if (income.status === 'Posted') {
      return res.status(400).json({
        success: false,
        message: 'Income already posted'
      });
    }

    let incomeForJournal = income;
    if (!income.locationId) {
      const resolvedLocationId = await resolveLocationId(
        prisma,
        companyId,
        pickRequestedLocationId(req),
        userId
      );
      incomeForJournal = await prisma.income.update({
        where: { id },
        data: { locationId: resolvedLocationId }
      });
    }

    // ─── ✅ Get income account from record ──────────────────────
    const incomeAccount = await prisma.chartOfAccount.findFirst({
      where: {
        id: income.incomeAccountId,
        companyId: companyId,
        type: 'Revenue'
      }
    });

    if (!incomeAccount) {
      return res.status(400).json({
        success: false,
        message: 'Income account not found. Please recreate the income record.'
      });
    }

    const posted = await IncomeModel.postIncome(id, userId);

    let cashOrBankAccount;

    if (income.paymentMethod === 'Cash') {
      cashOrBankAccount = await getOrCreateCashAccount(userId, companyId);
    } else if (income.bankAccountId) {
      const bankAccount = await prisma.bankAccount.findFirst({
        where: {
          id: income.bankAccountId,
          companyId: companyId},
        include: {
          chartOfAccount: true
        }
      });
      if (bankAccount && bankAccount.chartOfAccount) {
        cashOrBankAccount = bankAccount.chartOfAccount;
      }
    }

    if (!cashOrBankAccount) {
      cashOrBankAccount = await getOrCreateCashAccount(userId, companyId);
    }

    await createIncomeJournalEntry(userId, companyId, incomeForJournal, cashOrBankAccount, incomeAccount);

    // ─── Update bank/cash balance (INCREASE) ──────────────────
    if (income.bankAccountId) {
      const bankAccount = await prisma.bankAccount.findFirst({
        where: {
          id: income.bankAccountId,
          companyId: companyId}
      });
      if (bankAccount) {
        const newBalance = bankAccount.currentBalance + income.totalAmount;
        await prisma.bankAccount.update({
          where: { id: income.bankAccountId },
          data: { currentBalance: newBalance }
        });
        await prisma.chartOfAccount.update({
          where: { id: bankAccount.chartOfAccountId },
          data: { currentBalance: newBalance }
        });
      }
    } else if (cashOrBankAccount) {
      const newBalance = (cashOrBankAccount.currentBalance || 0) + income.totalAmount;
      await prisma.chartOfAccount.update({
        where: { id: cashOrBankAccount.id },
        data: { currentBalance: newBalance }
      });
    }

    // ─── Update income account balance (INCREASE) ────────────
    await prisma.chartOfAccount.update({
      where: { id: incomeAccount.id },
      data: { currentBalance: { increment: income.totalAmount } }
    });

    res.status(200).json({
      success: true,
      data: posted,
      message: 'Income posted successfully'
    });
  } catch (error) {
    console.error('❌ Post income error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};