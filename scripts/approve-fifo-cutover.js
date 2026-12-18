const fs = require('node:fs/promises');
require('dotenv').config();
const prisma = require('../prisma/client');
const { approveFifoCutover } = require('../warehouse/services/fifoCutoverService');

async function main() {
  const [file, applyFlag] = process.argv.slice(2);
  if (!file || (applyFlag && applyFlag !== '--apply')) {
    throw new Error('Usage: node scripts/approve-fifo-cutover.js approved-reconciliation.json [--apply]');
  }
  const approval = JSON.parse(await fs.readFile(file, 'utf8'));
  const rollback = new Error('FIFO readiness validation passed. Run with --apply to activate.');
  try {
    const cutover = await prisma.$transaction(async (tx) => {
      const result = await approveFifoCutover(tx, approval);
      if (!applyFlag) throw rollback;
      return result;
    }, { isolationLevel: 'Serializable' });
    process.stdout.write(`FIFO approved for ${cutover.companyId} at ${cutover.startsAt.toISOString()}\n`);
  } catch (error) {
    if (error !== rollback) throw error;
    process.stdout.write(`${error.message}\n`);
  }
}
main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
