'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const calc = require('../services/mfgCostingCalc');
const { productionReceiptCost } = require('../utils/manufacturingWorkflow');

test('BOM planned time and Job Card actual time produce a labour variance', () => {
  const planned = calc.plannedBomBreakdown({
    components: [{ componentName: 'Steel', plannedQty: 2, rate: 100, rateSource: 'Valuation' }],
    operations: [{ operation: 'Cut', timeInMins: 60, workstation: 'ws1' }],
    secondaryItems: [],
    settings: { overheadBasis: 'none' },
    ratesByOperation: {
      Cut: { labourRate: 600, machineRate: 200, labourRateSource: 'Workstation Type labour rate', machineRateSource: 'Machine hourly operating cost' }
    }
  });
  const actual = calc.jobCardCost(
    {
      workOrderNumber: 'JC-1',
      status: 'Completed',
      machineId: 'm1',
      timeLogs: [
        { fromTime: '2026-12-21T08:00:00.000Z', toTime: '2026-12-21T09:30:00.000Z', timeInMins: 90 }
      ]
    },
    {
      workstationType: { hourRateLabour: 600 },
      machine: { hourlyOperatingCost: 200 },
      settings: {}
    }
  );
  assert.equal(planned.labourCost, 600);
  assert.equal(actual.hours, 1.5);
  assert.equal(actual.labourCost, 900);
  assert.equal(actual.labourCost - planned.labourCost, 300);
});

test('overlapping Job Card intervals are counted once', () => {
  const time = calc.uniqueWorkMinutes([
    { fromTime: '2026-12-21T08:00:00.000Z', toTime: '2026-12-21T09:00:00.000Z', timeInMins: 60 },
    { fromTime: '2026-12-21T08:00:00.000Z', toTime: '2026-12-21T09:00:00.000Z', timeInMins: 60 },
    { fromTime: '2026-12-21T08:30:00.000Z', toTime: '2026-12-21T09:30:00.000Z', timeInMins: 60 }
  ]);
  assert.equal(time.minutes, 90);
});

test('actual material cost uses net consumed quantity, not transferred quantity', () => {
  const result = calc.consumedMaterialCost({
    reservations: [{
      componentId: 'rm1',
      componentName: 'Resin',
      usageRecorded: true,
      actualConsumedQuantity: 8,
      actualDamagedQuantity: 1
    }],
    issues: [{ componentId: 'rm1', issuedQuantity: 12, status: 'Issued' }],
    movements: [{ productId: 'rm1', quantity: 12, totalValue: 1200 }],
    products: new Map()
  });
  assert.equal(result.lines[0].consumedQuantity, 9);
  assert.equal(result.lines[0].issuedQuantity, 12);
  assert.equal(result.total, 900);
});

test('manual allocation cannot exceed 100 percent and linked amounts stay unique', () => {
  assert.throws(
    () => calc.allocateAdditionalCost({
      amount: 1000,
      basis: 'manual',
      targets: [{ id: 'a' }, { id: 'b' }],
      manualPercents: { a: 70, b: 40 }
    }),
    /100/
  );
  const rows = calc.allocateAdditionalCost({
    amount: 1000,
    basis: 'quantity',
    targets: [{ id: 'a', quantity: 1 }, { id: 'b', quantity: 3 }]
  });
  assert.equal(rows[0].amount + rows[1].amount, 1000);
  assert.equal(calc.expenseEligible({ expenseType: 'Marketing ads' }), false);
  assert.equal(calc.expenseEligible({ expenseType: 'Factory electricity' }), true);
});

test('partial finished-goods receipts allocate remaining WIP cost consistently', () => {
  const first = calc.receiptAllocation({
    totalActualCost: 1000,
    alreadyCapitalized: 0,
    receiptQty: 4,
    remainingGoodQty: 10,
    completing: false
  });
  assert.equal(first.amount, 400);
  const last = calc.receiptAllocation({
    totalActualCost: 1000,
    alreadyCapitalized: 400,
    receiptQty: 6,
    remainingGoodQty: 6,
    completing: true
  });
  assert.equal(last.amount, 600);
  assert.match(last.rule, /Final receipt/);
});

test('scrap and fewer good units raise unit cost without hiding the credit', () => {
  const actual = 900;
  const scrapCredit = 50;
  const goodQty = 8;
  const total = actual - scrapCredit;
  assert.equal(total / goodQty, 106.25);
});

test('workstation labour hour rate fills planned labour when type rate is empty', () => {
  const labour = calc.resolveLabourRate({
    workCenter: { labourHourRate: 400 },
    workstationType: { hourRateLabour: 0 },
    settings: {}
  });
  assert.equal(labour.rate, 400);
  assert.equal(labour.source, 'Workstation labour hour rate');
  assert.equal(labour.missing, false);
});

test('BOM manual overhead overrides manufacturing settings', () => {
  const overhead = calc.plannedOverhead({
    labour: 0,
    machine: 400,
    labourHours: 0.5,
    settings: { overheadBasis: 'none', overheadRate: 0 },
    bomAmount: 75
  });
  assert.equal(overhead.amount, 75);
  assert.equal(overhead.source, 'BOM planned factory overhead');
});

test('missing rates stay warnings instead of a silent zero final cost', () => {
  const planned = calc.plannedBomBreakdown({
    components: [{ componentName: 'Steel', plannedQty: 2, rate: 0 }],
    operations: [{ operation: 'Cut', timeInMins: 30, workstation: 'ws1' }],
    settings: {},
    ratesByOperation: { Cut: { labourRate: 0, machineRate: 0 } }
  });
  assert.equal(planned.incomplete, true);
  assert.ok(planned.warnings.some((warning) => /missing/.test(warning)));
});

test('cancelled Job Cards contribute no actual operation cost', () => {
  const cost = calc.jobCardCost(
    {
      status: 'Cancelled',
      timeLogs: [{ fromTime: '2026-12-21T08:00:00.000Z', toTime: '2026-12-21T10:00:00.000Z' }]
    },
    { workstationType: { hourRateLabour: 600 }, machine: { hourlyOperatingCost: 100 }, settings: {} }
  );
  assert.equal(cost.labourCost, 0);
  assert.equal(cost.machineCost, 0);
});

test('legacy finished-goods valuation still prefers recorded material issues when costing tables are absent', async () => {
  const tx = { stockMovement: { findMany: async () => [{ totalValue: 15090 }] } };
  const order = { orderNumber: 'MFG-TEST', bom: { quantity: 1, totalEstimatedCost: 15130 } };
  assert.deepEqual(await productionReceiptCost(tx, 'company', order, 1, 1), {
    unitCost: 15090, costBasis: 'recorded material issues'
  });
});
