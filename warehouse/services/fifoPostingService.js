const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { Prisma } = require('@prisma/client');
const BalanceCalculator = require('../../utils/balanceCalculator');
const { replayFifo, fifoError, stockKey } = require('./fifoReplay');
const { roundTo } = require('./inventoryMath');

const accountRoles = ['inventory', 'finished', 'wip', 'cogs', 'grni', 'conversion'];

async function lockCompany(tx, companyId) {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${`inventory-fifo:${companyId}`}, 0))`;
}

async function getFifoCutover(tx, companyId, { lock = false } = {}) {
  if (!companyId) return null;
  if (lock) await lockCompany(tx, companyId);
  return tx.inventoryFifoCutover.findUnique({ where: { companyId } });
}

function postingAccounts(event, result, originalEvent) {
  const roles = {};
  const add = (role, amount) => { roles[role] = roundTo((roles[role] || 0) + amount, 4); };
  const assets = (sign) => {
    for (const layer of result.layers) add(layer.assetRole || 'inventory', sign * layer.quantity * layer.rate);
  };

  if (event.kind === 'receipt') {
    add('inventory', result.amount);
    add('grni', -result.amount);
  } else if (event.kind === 'issue' || event.kind === 'material') {
    assets(-1);
    add(event.kind === 'material' ? 'wip' : 'cogs', result.amount);
  } else if (event.kind === 'restore') {
    assets(1);
    add(originalEvent.kind === 'material' ? 'wip' : 'cogs', -result.amount);
  } else if (event.kind === 'finished') {
    add('finished', result.amount);
    add('wip', -result.amount);
  } else if (event.kind === 'reverseReceipt') {
    assets(-1);
    add(originalEvent.kind === 'finished' ? 'wip' : 'grni', result.amount);
  } else if (event.kind === 'reverseConversion') {
    add('wip', -result.amount);
    add('conversion', result.amount);
  } else if (event.kind === 'conversion') {
    add('wip', result.amount);
    add('conversion', -result.amount);
  }

  // GL is posted at currency precision. Round one side by residual to balance splits.
  const entries = Object.entries(roles);
  const rounded = entries.map(([role, amount]) => [role, Math.round(amount * 100)]);
  if (rounded.length) rounded.at(-1)[1] -= rounded.reduce((sum, [, amount]) => sum + amount, 0);
  return Object.fromEntries(rounded.filter(([, amount]) => amount !== 0));
}

async function postJournalDelta(tx, cutover, posting, previous, next, trigger, userId) {
  const roles = new Set([...Object.keys(previous), ...Object.keys(next)]);
  const byAccount = new Map();
  for (const role of roles) {
    const change = (next[role] || 0) - (previous[role] || 0);
    const accountId = cutover.accounts[role];
    byAccount.set(accountId, (byAccount.get(accountId) || 0) + change);
  }
  const differences = [...byAccount].filter(([, amount]) => amount !== 0);
  if (!differences.length) return null;

  const fiscalYear = await tx.fiscalYear.findFirst({
    where: {
      companyId: cutover.companyId, startDate: { lte: posting.postingDate }, endDate: { gte: posting.postingDate },
    },
    select: { id: true, status: true },
  });
  if (fiscalYear && fiscalYear.status !== 'Open') {
    throw fifoError('FIFO repost affects a closed fiscal year.', 'FIFO_CLOSED_PERIOD');
  }

  const accounts = await tx.chartOfAccount.findMany({
    where: { id: { in: differences.map(([id]) => id) }, companyId: cutover.companyId, isActive: true },
  });
  if (accounts.length !== differences.length) throw fifoError('FIFO journal accounts must be active in this company.');
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const lines = differences.map(([id, amount]) => {
    const account = byId.get(id);
    return {
      accountId: id, accountName: account.name, accountCode: account.code,
      debit: Math.max(amount, 0) / 100, credit: Math.max(-amount, 0) / 100,
    };
  });

  const journal = await tx.journalEntry.create({
    data: {
      entryNumber: `JE-FIFO-${randomUUID()}`,
      reference: posting.input.reference || posting.postingKey,
      description: `FIFO ${posting.input.kind}${posting.id === trigger.id ? '' : ' valuation repost'}`,
      type: posting.id === trigger.id ? 'Normal' : 'Adjustment',
      companyId: cutover.companyId,
      date: posting.postingDate,
      fiscalYearId: fiscalYear?.id,
      locationId: posting.input.locationId,
      createdBy: userId,
      postedBy: userId,
      postedAt: new Date(),
      status: 'Posted',
      lines: { create: lines },
    },
    include: { lines: true },
  });
  await BalanceCalculator.applyJournalLines(tx, journal.lines);
  return journal.id;
}

async function postFifoEvent(tx, cutover, { postingKey, postingDate, movementId, userId, input }) {
  const companyId = cutover.companyId;
  await lockCompany(tx, companyId);
  if (!Number.isFinite(+postingDate)) throw fifoError('A valid FIFO posting date is required.');
  if (+postingDate < +new Date(cutover.startsAt)) {
    throw fifoError('Posting date precedes the approved FIFO cutover.');
  }
  if (!['conversion', 'reverseConversion', 'settleReceipts', 'reverseSettlement'].includes(input.kind) &&
      (!input.productId || !input.locationId || !Number.isFinite(input.quantity) || input.quantity <= 0)) {
    throw fifoError('FIFO movements require an item, warehouse and positive base quantity.');
  }
  if (['material', 'finished', 'conversion', 'reverseConversion'].includes(input.kind) && !input.productionKey) {
    throw fifoError('FIFO manufacturing requires a production order reference.');
  }
  const existing = await tx.inventoryFifoPosting.findUnique({
    where: { companyId_postingKey: { companyId, postingKey } },
  });
  if (existing) {
    if (!isDeepStrictEqual(existing.input, input) || +existing.postingDate !== +postingDate ||
        (movementId && existing.movementId !== movementId)) {
      throw fifoError('FIFO posting key was already used for another movement.', 'FIFO_DUPLICATE_KEY');
    }
    return existing;
  }

  const trigger = await tx.inventoryFifoPosting.create({
    data: { companyId, postingKey, postingDate, movementId, input },
  });
  const postings = await tx.inventoryFifoPosting.findMany({
    where: { companyId }, orderBy: [{ postingDate: 'asc' }, { sequence: 'asc' }],
  });
  const { results, warehouse } = replayFifo(cutover.openings, postings);
  for (const posting of postings) {
    const parsed = results.get(posting.id);
    const accounting = postingAccounts(parsed.event, parsed.result, results.get(parsed.event.sourceId)?.event);
    const result = { ...parsed.result, accounting };
    if (isDeepStrictEqual(posting.result, result)) continue;

    const journalId = await postJournalDelta(
      tx, cutover, posting, posting.result?.accounting || {}, accounting, trigger, userId
    );
    await tx.inventoryFifoRevision.create({
      data: {
        postingId: posting.id, triggerId: trigger.id, journalId,
        previousResult: posting.result ?? Prisma.DbNull, newResult: result,
      },
    });
    await tx.inventoryFifoPosting.update({ where: { id: posting.id }, data: { result } });
    if (posting.movementId) {
      await tx.stockMovement.update({
        where: { id: posting.movementId },
        data: { totalValue: result.amount, unitCost: result.amount / parsed.event.quantity },
      });
    }
    if (posting.id === trigger.id) trigger.result = result;
  }

  for (const productId of new Set(postings.map((posting) => posting.input.productId).filter(Boolean))) {
    const stocks = await tx.productStock.findMany({ where: { companyId, productId } });
    let totalValue = 0;
    for (const stock of stocks) {
      const state = warehouse.get(stockKey(productId, stock.locationId));
      if (roundTo(stock.currentStock) !== (state?.quantity ?? 0)) {
        throw fifoError('On-hand and FIFO layer quantities differ. Reconcile stock before posting.');
      }
      const value = state?.layers.balanceValue(state.quantity) ?? (state?.quantity ? null : 0);
      if (value == null) throw fifoError('Existing FIFO layer has unverified cost.', 'FIFO_UNKNOWN_COST');
      totalValue += value;
    }
    await tx.product.update({ where: { id: productId }, data: { totalValue: roundTo(totalValue, 4) } });
  }
  return trigger;
}

async function postConversion(tx, { companyId, productionKey, amount, postingDate, postingKey, sourceReference, userId }) {
  const cutover = await getFifoCutover(tx, companyId, { lock: true });
  if (!cutover) throw fifoError('FIFO cutover has not been approved.');
  return postFifoEvent(tx, cutover, {
    postingKey, postingDate, userId,
    input: { kind: 'conversion', productionKey, unitCost: amount, reference: sourceReference || productionKey },
  });
}

module.exports = { getFifoCutover, postFifoEvent, postConversion, accountRoles, lockCompany };
