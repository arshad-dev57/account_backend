'use strict';
/**
 * Zero every customer's loyalty points balance for all companies in the
 * connected database, and disable the loyalty earn rule so future sales do
 * not accrue points again. Idempotent — safe to run more than once.
 *
 * Usage:  DATABASE_URL=postgres://... node scripts/zero-loyalty-points.js
 */
const db = require('../prisma/client');

const DISABLED_RULE = { enabled: false, spendAmount: 1, points: 1, minimumSale: 0 };

(async () => {
  const customers = await db.customer.updateMany({ data: { loyaltyPoints: 0 } });

  const companies = await db.company.findMany({ select: { id: true, name: true } });
  const existing = await db.setting.findMany({
    where: { category: 'pos_documents', name: 'loyaltyRule' },
    select: { companyId: true, metadata: true },
  });
  const byCompany = new Map(existing.map(r => [r.companyId, r.metadata]));

  let disabled = 0;
  for (const c of companies) {
    const meta = byCompany.get(c.id);
    if (meta?.value?.enabled === false) continue;
    const actor = await db.user.findFirst({ where: { companyId: c.id }, select: { id: true } });
    if (!actor) continue;
    await db.setting.upsert({
      where: { category_name_companyId: { companyId: c.id, category: 'pos_documents', name: 'loyaltyRule' } },
      update: { metadata: { ...(meta ?? {}), value: DISABLED_RULE } },
      create: { company: { connect: { id: c.id } }, category: 'pos_documents', name: 'loyaltyRule', metadata: { value: DISABLED_RULE }, creator: { connect: { id: actor.id } } },
    });
    disabled++;
  }

  console.log(`[loyalty] zeroed points on ${customers.count} customers; earn rule disabled for ${disabled} compan${disabled === 1 ? 'y' : 'ies'} (${companies.length} total).`);
  await db.$disconnect();
})().catch(async e => { console.error('[loyalty] failed:', e.message); await db.$disconnect(); process.exit(1); });
