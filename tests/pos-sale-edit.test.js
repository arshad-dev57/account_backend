const { test } = require('node:test');
const assert = require('node:assert/strict');

test('sale revision replaces the original lines, reverses the posted journal and rejects stale versions', async t => {
  const stub = (path, exports) => {
    const key = require.resolve(path);
    const before = require.cache[key];
    require.cache[key] = { exports };
    t.after(() => {
      if (before) require.cache[key] = before;
      else delete require.cache[key];
    });
  };
  const old = {
    id: 's', invoiceNumber: 'POS11', companyId: 'c', shiftId: 'shift', shift: { status: 'Open' },
    createdBy: 'original', updatedAt: new Date(), status: 'Completed', items: [], payments: [],
    fiscalYearId: null, returns: [], journalEntry: { status: 'Posted', lines: [
      { accountId: 'cash', debit: 60, credit: 0 }, { accountId: 'income', debit: 0, credit: 60 },
    ] },
  };
  const journals = [];
  const tx = {
    pOSSale: {
      findFirst: async ({ where }) => {
        assert.deepEqual(where, { id: 's', companyId: 'c' });
        return old;
      },
      update: async ({ where, data }) => {
        assert.equal(where.id, old.id);
        if (data.status === 'Cancelled') return data;
        assert.deepEqual(data.items.deleteMany, {});
        assert.deepEqual(data.payments.deleteMany, {});
        return { ...data, items: data.items.create, payments: data.payments.create };
      },
    },
    customer: {
      findFirst: async () => ({ id: 'buyer' }),
      update: async ({ where, data }) => {
        assert.deepEqual(where, { id: 'buyer', companyId: 'c' });
        return { loyaltyPoints: 7 + data.loyaltyPoints.increment, outstandingBalance: 80 };
      },
    },
    product: { findMany: async () => [] },
    companyTaxProfile: { findUnique: async () => null },
    chartOfAccount: { findFirst: async () => ({ id: 'account' }) },
    fiscalYear: { findFirst: async () => null },
    pOSAuditLog: { create: async () => ({}) },
    journalEntry: { create: async ({ data }) => {
      journals.push(data.lines.create);
      return { id: 'je', lines: data.lines.create };
    } },
  };
  stub('../prisma/client', { $transaction: (run, options) => {
    assert.equal(options.isolationLevel, 'Serializable');
    return run(tx);
  } });
  stub('../warehouse/services/fifoPostingService', { getFifoCutover: async () => null, postFifoEvent: async () => {} });
  stub('../warehouse/services/stockAccountingService', { findOrCreateInventoryAccount: async () => ({ id: 'inventory' }) });
  stub('../utils/balanceCalculator', { applyJournalLines: async () => {} });
  stub('../utils/cashAccountHelper', { getOrCreateCashAccount: async () => ({ id: 'cash' }) });
  stub('../services/salesAgentSettingsService', { resolveAgentCommission: async () => ({}) });
  const model = require('../pos/models/POSSale');
  const input = {
    customerId: 'buyer', invoiceDetails: { transport: { 'Rider Name': 'Rider' } },
    expectedUpdatedAt: old.updatedAt.toISOString(), grandTotal: 100, taxTotal: 0, discountTotal: 0,
    items: [{ productName: 'Tea', quantity: 2, unitPrice: 50 }],
    payments: [{ paymentMethod: 'Cash', amount: 100 }], additionalCharges: {},
  };
  const update = () => model.updateSale({ saleId: 's', createdBy: 'manager', companyId: 'c', input });
  const result = await update();
  assert.equal(result.invoiceNumber, old.invoiceNumber);
  assert.equal(result.createdBy, old.createdBy);
  assert.equal(result.grandTotal, 100);
  assert.deepEqual(result.deviceInfo.invoiceDetails, {
    transport: { 'Rider Name': 'Rider' }, earnedPoints: 100, availablePoints: 107, previousBalance: 80,
  });
  assert.equal(journals.length, 2);
  assert.equal(journals[0][0].credit, 60);
  assert.equal(journals[0][1].debit, 60);
  assert.equal(journals[1][0].debit, 100);
  input.expectedUpdatedAt = 'obsolete';
  await assert.rejects(update, /Sale changed/);
  old.returns.push({});
  await assert.rejects(update, /without returns/);
  assert.equal(journals.length, 2);
});
