'use strict';

// Existing companies earned one point per whole currency unit.
const defaultRule = Object.freeze({ enabled: true, spendAmount: 1, points: 1, minimumSale: 0 });

function validRule(rule) {
  const money = value => Number.isFinite(value) && value >= 0 && value <= 1e9 &&
    Math.round(value * 100) / 100 === value;
  return rule && typeof rule.enabled === 'boolean' && money(rule.spendAmount) &&
    rule.spendAmount > 0 && money(rule.minimumSale) &&
    Number.isSafeInteger(rule.points) && rule.points > 0 && rule.points <= 1000000;
}

function earnedPoints(total, rule) {
  const cents = Math.round(total * 100);
  if (!rule.enabled || cents < Math.round(rule.minimumSale * 100)) return 0;
  const points = Math.floor(Math.max(0, cents) / Math.round(rule.spendAmount * 100)) * rule.points;
  if (!Number.isSafeInteger(points) || points > 2147483647) throw Error('Loyalty award exceeds the supported points balance.');
  return points;
}

async function companyRule(tx, companyId) {
  const row = await tx.setting.findUnique({where:{category_name_companyId:{
    companyId, category:'pos_documents', name:'loyaltyRule',
  }}});
  return row?.metadata?.value ?? defaultRule;
}

module.exports = { defaultRule, validRule, earnedPoints, companyRule };
