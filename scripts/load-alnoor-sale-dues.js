'use strict';
require('dotenv').config({quiet:true});
const {execFileSync} = require('node:child_process');
const prisma = require('../prisma/client');
const company = '9e48116d-55e6-4fd5-ae9a-7fb73c124fff';
async function run() {
  if (new URL(process.env.DATABASE_URL).hostname !== 'localhost') throw Error('Local database required');
  const rows = JSON.parse(execFileSync('sqlite3', ['-readonly', '-json', process.argv[2],
    'SELECT txn_id AS id, CAST(round(txn_current_balance * 100) AS INTEGER) AS due FROM kb_transactions WHERE txn_type=1 AND txn_current_balance >= 0 AND txn_current_balance <= coalesce(txn_cash_amount,0)+coalesce(txn_balance_amount,0)+0.005'],
    {encoding:'utf8', maxBuffer: 16000000}));
  await prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('ALTER TABLE legacy_ledger_entries ADD COLUMN IF NOT EXISTS snapshot_due_cents integer');
    const count = await tx.$executeRaw`UPDATE legacy_ledger_entries e SET snapshot_due_cents = s.due
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) s(id integer, due integer)
      WHERE e.company_id = ${company} AND e.type = 'SALE' AND e.legacy_txn_id = s.id`;
    if (count !== rows.length) throw Error(`Matched ${count} of ${rows.length} sales`);
    console.log(`Verified ${count} sale balances`);
  }, {timeout: 60000});
}
run().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
