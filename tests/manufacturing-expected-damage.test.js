'use strict';

const assert = require('assert');
const workflow = require('../utils/manufacturingWorkflow');
const capacity = require('../services/productionCapacityService');

const crc = {
  componentName: 'CRC Sheet',
  quantity: 1.35,
  unitOfMeasure: 'KG',
  expectedDamageMode: 'qty',
  expectedDamageQty: 0.1,
  scrapPercentage: 0
};
const nut = {
  componentName: 'Spot Nutt',
  quantity: 5,
  unitOfMeasure: 'Pcs',
  expectedDamageMode: 'none',
  expectedDamageQty: 0,
  scrapPercentage: 0
};

function caseFixedQtyRequirement() {
  const crcReq = workflow.componentRequirement(crc, 20, 1);
  assert.strictEqual(crcReq.normalQuantity, 27);
  assert.strictEqual(crcReq.expectedDamageQuantity, 2);
  assert.strictEqual(crcReq.totalQuantity, 29);
  const nutReq = workflow.componentRequirement(nut, 20, 1);
  assert.strictEqual(nutReq.normalQuantity, 100);
  assert.strictEqual(nutReq.expectedDamageQuantity, 0);
  assert.strictEqual(nutReq.totalQuantity, 100);
}

function casePercentIsOfNormalRequirement() {
  const row = {
    componentName: 'CRC Sheet',
    quantity: 1.35,
    unitOfMeasure: 'KG',
    expectedDamageMode: 'percent',
    expectedDamageQty: 0,
    scrapPercentage: 10
  };
  const req = workflow.componentRequirement(row, 20, 1);
  assert.strictEqual(req.normalQuantity, 27);
  assert.strictEqual(req.expectedDamageQuantity, 2.7);
  assert.strictEqual(req.totalQuantity, 29.7);
}

function caseMutualExclusion() {
  assert.throws(
    () =>
      workflow.assertComponentDamage({
        componentName: 'CRC Sheet',
        quantity: 1.35,
        unitOfMeasure: 'KG',
        expectedDamageMode: 'qty',
        expectedDamageQty: 0.1,
        scrapPercentage: 5
      }),
    /not both/
  );
}

function caseNegativeAndMissingUnit() {
  assert.throws(
    () =>
      workflow.assertComponentDamage({
        componentName: 'CRC Sheet',
        quantity: 1.35,
        unitOfMeasure: 'KG',
        expectedDamageQty: -0.1
      }),
    /cannot be negative/
  );
  assert.throws(
    () =>
      workflow.assertComponentDamage({
        componentName: 'CRC Sheet',
        quantity: 1.35,
        unitOfMeasure: '',
        expectedDamageQty: 0
      }),
    /unit of measure is required/
  );
}

function caseOldBomDefaultsToZeroDamage() {
  const req = workflow.componentRequirement(
    { quantity: 1.35, unitOfMeasure: 'KG', scrapPercentage: 0 },
    20,
    1
  );
  assert.strictEqual(req.expectedDamageQuantity, 0);
  assert.strictEqual(req.totalQuantity, 27);
}

function caseLegacyScrapPercentStillApplies() {
  const req = workflow.componentRequirement(
    { quantity: 1.35, unitOfMeasure: 'KG', scrapPercentage: 10 },
    20,
    1
  );
  assert.strictEqual(req.expectedDamageQuantity, 2.7);
}

function caseFractionalPrecision() {
  const req = workflow.componentRequirement(crc, 3, 1);
  assert.strictEqual(req.normalQuantity, 4.05);
  assert.strictEqual(req.expectedDamageQuantity, 0.3);
  assert.strictEqual(req.totalQuantity, 4.35);
}

function caseProcessLossDoesNotReplaceComponentDamage() {
  const per = workflow.componentPerUnit(crc, 1, {
    applyDamage: true,
    processLossMultiplier: 1.1
  });
  assert.strictEqual(per.normalPerUnit, 1.485);
  assert.strictEqual(per.damagePerUnit, 0.11);
  assert.strictEqual(per.totalPerUnit, 1.595);
}

function caseCapacityToggleUsesSavedDamage() {
  const bom = { quantity: 1, processLossPercentage: 0, components: [crc, nut] };
  const withDamage = capacity.perUnitComponents(bom, { applyScrap: true, applyProcessLoss: false });
  const crcLine = withDamage.find((row) => row.productName === 'CRC Sheet');
  const nutLine = withDamage.find((row) => row.productName === 'Spot Nutt');
  assert.strictEqual(crcLine.normalPerUnit, 1.35);
  assert.strictEqual(crcLine.damagePerUnit, 0.1);
  assert.strictEqual(crcLine.qtyPerUnit, 1.45);
  assert.strictEqual(nutLine.qtyPerUnit, 5);

  const withoutDamage = capacity.perUnitComponents(bom, { applyScrap: false, applyProcessLoss: false });
  const crcOff = withoutDamage.find((row) => row.productName === 'CRC Sheet');
  assert.strictEqual(crcOff.damagePerUnit, 0);
  assert.strictEqual(crcOff.qtyPerUnit, 1.35);
}

function caseCapacityPlanUsesTotalRequirement() {
  const needs = new Map([
    [
      'crc',
      {
        productId: 'crc',
        productName: 'CRC Sheet',
        unit: 'KG',
        qtyPerUnit: 1.45,
        normalPerUnit: 1.35,
        damagePerUnit: 0.1
      }
    ]
  ]);
  const stock = new Map([['crc', { available: 40, reserved: 0, current: 40, minimum: 0 }]]);
  const result = capacity.materialRows(
    needs,
    stock,
    new Map(),
    new Map(),
    { stockMode: 'available', includeIncoming: false, safetyPercent: 0 },
    20
  );
  const row = result.rows[0];
  assert.strictEqual(row.normalRequired, 27);
  assert.strictEqual(row.expectedDamage, 2);
  assert.strictEqual(row.required, 29);
  assert.strictEqual(row.shortage, 0);
}

function caseActualDamageVariance() {
  const breakdown = workflow.reservationBreakdown(
    {
      requiredQuantity: 29,
      normalQuantity: 27,
      expectedDamageQuantity: 2,
      actualConsumedQuantity: 27,
      actualDamagedQuantity: 1.6,
      usageRecorded: true
    },
    crc,
    20,
    1
  );
  assert.strictEqual(breakdown.expectedDamageQuantity, 2);
  assert.strictEqual(breakdown.actualDamagedQuantity, 1.6);
  assert.strictEqual(breakdown.actualDamageVariance, -0.4);
}

function caseExpectedDamageIsNotActual() {
  const breakdown = workflow.reservationBreakdown(
    {
      requiredQuantity: 29,
      normalQuantity: 27,
      expectedDamageQuantity: 2,
      actualConsumedQuantity: 0,
      actualDamagedQuantity: 0,
      usageRecorded: false
    },
    crc,
    20,
    1
  );
  assert.strictEqual(breakdown.usageRecorded, false);
  assert.strictEqual(breakdown.actualDamagedQuantity, 0);
}

function caseUsageCannotExceedIssued() {
  assert.throws(
    () =>
      workflow.assertActualUsage({
        actualConsumedQuantity: 27,
        actualDamagedQuantity: 3,
        issuedQuantity: 29,
        componentName: 'CRC Sheet'
      }),
    /cannot exceed issued/
  );
  const ok = workflow.assertActualUsage({
    actualConsumedQuantity: 27,
    actualDamagedQuantity: 1.6,
    issuedQuantity: 29,
    componentName: 'CRC Sheet'
  });
  assert.strictEqual(ok.damaged, 1.6);
}

function caseNormalizeClearsTheOtherMode() {
  const qty = workflow.normalizeDamageFields({
    expectedDamageMode: 'qty',
    expectedDamageQty: 0.1,
    scrapPercentage: 0
  });
  assert.strictEqual(qty.expectedDamageMode, 'qty');
  assert.strictEqual(qty.scrapPercentage, 0);
  const pct = workflow.normalizeDamageFields({
    expectedDamageMode: 'percent',
    expectedDamageQty: 0,
    scrapPercentage: 4
  });
  assert.strictEqual(pct.expectedDamageQty, 0);
  assert.strictEqual(pct.scrapPercentage, 4);
}

caseFixedQtyRequirement();
casePercentIsOfNormalRequirement();
caseMutualExclusion();
caseNegativeAndMissingUnit();
caseOldBomDefaultsToZeroDamage();
caseLegacyScrapPercentStillApplies();
caseFractionalPrecision();
caseProcessLossDoesNotReplaceComponentDamage();
caseCapacityToggleUsesSavedDamage();
caseCapacityPlanUsesTotalRequirement();
caseActualDamageVariance();
caseExpectedDamageIsNotActual();
caseUsageCannotExceedIssued();
caseNormalizeClearsTheOtherMode();

console.log('manufacturing-expected-damage tests passed');
