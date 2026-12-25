const { test } = require('node:test');
const assert = require('node:assert/strict');

test('print format is a company preference independent of the receipt template', async () => {
  const rows = new Map();
  const prismaPath = require.resolve('../prisma/client');
  const controllerPath = require.resolve('../pos/controllers/posReceiptSettingsController');
  const original = require.cache[prismaPath];
  const setting = {
    async findUnique({ where }) {
      return rows.get(JSON.stringify(where.category_name_companyId));
    },
    async upsert({ where, create, update }) {
      const key = JSON.stringify(where.category_name_companyId);
      const row = rows.has(key) ? { ...rows.get(key), ...update } : create;
      rows.set(key, row);
      return row;
    },
  };
  require.cache[prismaPath] = { exports: { setting } };
  const controller = require(controllerPath);
  delete require.cache[controllerPath];
  if (original) require.cache[prismaPath] = original;
  else delete require.cache[prismaPath];

  async function call(companyId, mode, role = 'admin') {
    const req = { user: { id: 'actor', role, companyId }, body: { salePrintMode: mode, companyId: 'other' } };
    const res = {
      code: 200,
      status(code) { this.code = code; return this; },
      json(body) { this.body = body; },
    };
    if (typeof mode === 'object') {
      await controller.updateCharges({ ...req, body: mode }, res);
      return res;
    }
    await (mode === undefined ? controller.getPrintSettings : controller.updatePrintSettings)(req, res);
    return res;
  }

  assert.equal((await call('a')).body.data.salePrintMode, null);
  assert.equal((await call('a', 'invalid')).code, 400);
  assert.equal((await call('a', 'report', 'cashier')).code, 403);
  assert.equal((await call(null, 'receipt')).code, 400);
  assert.equal(rows.size, 0);
  assert.equal((await call('a', 'report')).code, 200);
  assert.equal((await call('a', undefined, 'cashier')).body.data.salePrintMode, 'report');
  assert.equal((await call('other')).body.data.salePrintMode, null);
  assert.equal((await call('a', 'receipt')).code, 200);
  assert.equal((await call('a')).body.data.salePrintMode, 'receipt');
  const flags = { shipping: true, packaging: false, adjustment: true };
  assert.equal((await call('a', flags, 'cashier')).code, 403);
  assert.equal((await call('a', {shipping: 1})).code, 400);
  assert.equal((await call('a', flags)).code, 200);
  assert.deepEqual((await call('a')).body.data.additionalCharges, flags);
  assert.deepEqual((await call('other')).body.data.additionalCharges, {});
  assert.equal((await call('a')).body.data.salePrintMode, 'receipt');
  assert.equal(rows.size, 2);
  assert.equal([...rows.values()][0].category, 'pos_print');
});

test('invoice amounts reconcile signed charges, partial credit and split tender', () => {
  const { invoiceAmounts } = require('../pos/models/invoiceAmounts');
  const additionalCharges = { shipping: 20, packaging: 10, adjustment: -4 };
  const payments = [
    { paymentMethod: 'Cash', amount: 160 },
    { paymentMethod: 'Card', amount: 40 },
    { paymentMethod: 'Credit', amount: 225 },
  ];
  assert.deepEqual(invoiceAmounts({ base: 399, payments, additionalCharges }), {
    grandTotal: 425, paidAmount: 200, changeAmount: 0, charges: additionalCharges
  });
  assert.throws(() => invoiceAmounts({ base: 399, payments, additionalCharges: { shipping: -1 } }));
  assert.throws(() => invoiceAmounts({ base: 399, payments, additionalCharges: {} }));
  assert.equal(invoiceAmounts({ base: 399, payments: [{ amount: 400 }] }).changeAmount, 1);
});
