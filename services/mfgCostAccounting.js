'use strict';

/**
 * Absorb manufacturing conversion costs into WIP without recreating payroll
 * or vendor payables that already exist on salary, expense or purchase invoices.
 *
 * Pre-FIFO: Dr WIP / Cr absorption or original expense account.
 * FIFO companies: post the same amount through FIFO conversion so replay stays aligned.
 */

const { money } = require('./mfgCostingCalc');
const {
  findOrCreateInventoryRoleAccount,
  createStockJournalEntry
} = require('../warehouse/services/stockAccountingService');

async function findOrCreateNamedAccount(tx, companyId, userId, spec) {
  let account = await tx.chartOfAccount.findFirst({
    where: { companyId, isActive: true, code: spec.code }
  });
  if (account) return account;
  account = await tx.chartOfAccount.findFirst({
    where: { companyId, isActive: true, name: { equals: spec.name, mode: 'insensitive' } }
  });
  if (account) return account;
  return tx.chartOfAccount.create({
    data: {
      code: spec.code,
      name: spec.name,
      type: spec.type,
      parentAccount: spec.parentAccount,
      openingBalance: 0,
      currentBalance: 0,
      balanceType: spec.balanceType,
      description: spec.description,
      isActive: true,
      createdBy: userId || 'SYSTEM',
      companyId
    }
  });
}

async function creditAccountFor(tx, companyId, userId, kind, expenseAccountId) {
  if (expenseAccountId) {
    const linked = await tx.chartOfAccount.findFirst({
      where: { id: expenseAccountId, companyId, isActive: true }
    });
    if (linked) return linked;
  }
  if (kind === 'labour') {
    const salary = await tx.chartOfAccount.findFirst({
      where: {
        companyId,
        isActive: true,
        OR: [{ code: '6100' }, { name: { equals: 'Salary Expense', mode: 'insensitive' } }]
      }
    });
    if (salary) return salary;
    return findOrCreateNamedAccount(tx, companyId, userId, {
      code: '5210',
      name: 'Manufacturing Labour Absorbed',
      type: 'Expense',
      parentAccount: 'Cost of Goods Sold',
      balanceType: 'Credit',
      description: 'Credit when Job Card labour is absorbed into WIP. Payroll payable is not created again.'
    });
  }
  if (kind === 'additional' || kind === 'overhead' || kind === 'machine' || kind === 'subcontract') {
    return findOrCreateNamedAccount(tx, companyId, userId, {
      code: '2155',
      name: 'Accrued Manufacturing Costs',
      type: 'Liability',
      parentAccount: 'Current Liabilities',
      balanceType: 'Credit',
      description: 'Accrual for production costs that are not yet linked to a posted expense or purchase invoice.'
    });
  }
  return findOrCreateNamedAccount(tx, companyId, userId, {
    code: '5220',
    name: 'Manufacturing Overhead Absorbed',
    type: 'Expense',
    parentAccount: 'Cost of Goods Sold',
    balanceType: 'Credit',
    description: 'Credit when factory overhead is absorbed into WIP.'
  });
}

async function existingPosting(tx, companyId, postingKey) {
  if (!tx.manufacturingCostPosting) return null;
  return tx.manufacturingCostPosting.findUnique({
    where: { companyId_postingKey: { companyId, postingKey } }
  });
}

async function postAbsorption(tx, {
  companyId,
  userId,
  productionOrderId,
  productionKey,
  amount,
  kind,
  sourceType,
  sourceId,
  postingKey,
  description,
  expenseAccountId,
  postingDate
}) {
  const amt = money(amount);
  if (!(amt > 0) || !tx.manufacturingCostPosting) return null;
  const prior = await existingPosting(tx, companyId, postingKey);
  if (prior && prior.status === 'Posted') return prior;

  const { getFifoCutover, postConversion } = require('../warehouse/services/fifoPostingService');
  const cutover = await getFifoCutover(tx, companyId, { lock: true });
  let journalEntryId = null;
  if (cutover) {
    const posting = await postConversion(tx, {
      companyId,
      userId,
      productionKey,
      amount: amt,
      postingDate: postingDate || new Date(),
      postingKey,
      sourceReference: description || postingKey
    });
    journalEntryId = posting?.journalId || posting?.id || null;
  } else {
    const wip = await findOrCreateInventoryRoleAccount(tx, companyId, userId, 'wip');
    const credit = await creditAccountFor(tx, companyId, userId, kind, expenseAccountId);
    const journal = await createStockJournalEntry(tx, {
      companyId,
      userId,
      description: description || `Manufacturing ${kind} absorbed into WIP`,
      reference: productionKey,
      debitAccount: wip,
      creditAccount: credit,
      amount: amt,
      postingDate: postingDate || new Date()
    });
    journalEntryId = journal?.id || null;
  }

  if (prior && prior.status === 'Reversed') {
    return tx.manufacturingCostPosting.update({
      where: { id: prior.id },
      data: { status: 'Posted', amount: amt, journalEntryId, createdBy: userId }
    });
  }

  return tx.manufacturingCostPosting.create({
    data: {
      companyId,
      productionOrderId,
      sourceType,
      sourceId,
      kind,
      amount: amt,
      postingKey,
      journalEntryId,
      status: 'Posted',
      createdBy: userId
    }
  });
}

async function reverseAbsorption(tx, { companyId, userId, postingKey, description, postingDate }) {
  if (!tx.manufacturingCostPosting) return null;
  const prior = await existingPosting(tx, companyId, postingKey);
  if (!prior || prior.status === 'Reversed') return prior;

  const { getFifoCutover, postFifoEvent } = require('../warehouse/services/fifoPostingService');
  const cutover = await getFifoCutover(tx, companyId, { lock: true });
  let journalEntryId = prior.journalEntryId;
  if (cutover) {
    const original = await tx.inventoryFifoPosting.findFirst({
      where: { companyId, postingKey }
    });
    if (original) {
      await postFifoEvent(tx, cutover, {
        postingKey: `reverse-conversion:${original.id}`,
        postingDate: postingDate || new Date(),
        userId,
        input: {
          kind: 'reverseConversion',
          sourceId: original.id,
          productionKey: original.input?.productionKey,
          reference: original.input?.reference
        }
      });
    }
  } else if (prior.journalEntryId) {
    const original = await tx.journalEntry.findFirst({
      where: { id: prior.journalEntryId, companyId },
      include: { lines: true }
    });
    if (original?.lines?.length === 2) {
      const debit = original.lines.find((line) => Number(line.debit) > 0);
      const credit = original.lines.find((line) => Number(line.credit) > 0);
      if (debit && credit) {
        const wip = await tx.chartOfAccount.findUnique({ where: { id: debit.accountId } });
        const creditAccount = await tx.chartOfAccount.findUnique({ where: { id: credit.accountId } });
        const journal = await createStockJournalEntry(tx, {
          companyId,
          userId,
          description: description || `Reversal of ${original.description}`,
          reference: original.reference,
          debitAccount: creditAccount,
          creditAccount: wip,
          amount: prior.amount,
          postingDate: postingDate || new Date()
        });
        journalEntryId = journal?.id || journalEntryId;
      }
    }
  }

  return tx.manufacturingCostPosting.update({
    where: { id: prior.id },
    data: { status: 'Reversed', journalEntryId }
  });
}

async function trueUpFinishedGoods(tx, {
  companyId,
  userId,
  productionOrderId,
  productionKey,
  delta,
  postingDate
}) {
  const amt = money(Math.abs(delta));
  if (!(amt > 0)) return null;
  const { getFifoCutover } = require('../warehouse/services/fifoPostingService');
  const cutover = await getFifoCutover(tx, companyId, { lock: true });
  if (cutover) return { skipped: true, reason: 'FIFO cutover keeps finished-goods value on FIFO layers' };
  const fg = await findOrCreateInventoryRoleAccount(tx, companyId, userId, 'finished_goods');
  const wip = await findOrCreateInventoryRoleAccount(tx, companyId, userId, 'wip');
  const increase = delta > 0;
  return createStockJournalEntry(tx, {
    companyId,
    userId,
    description: increase
      ? `Finished goods true-up for ${productionKey}`
      : `Finished goods true-up reversal for ${productionKey}`,
    reference: productionKey,
    debitAccount: increase ? fg : wip,
    creditAccount: increase ? wip : fg,
    amount: amt,
    postingDate: postingDate || new Date()
  });
}

async function reverseOrderAbsorptions(tx, { companyId, userId, productionOrderId }) {
  if (!tx.manufacturingCostPosting) return 0;
  const rows = await tx.manufacturingCostPosting.findMany({
    where: { companyId, productionOrderId, status: 'Posted' }
  });
  for (const row of rows) {
    await reverseAbsorption(tx, {
      companyId,
      userId,
      postingKey: row.postingKey,
      description: `Cancel Work Order absorption ${row.kind}`
    });
  }
  return rows.length;
}

module.exports = {
  postAbsorption,
  reverseAbsorption,
  reverseOrderAbsorptions,
  trueUpFinishedGoods,
  findOrCreateNamedAccount
};
