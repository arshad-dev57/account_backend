const prisma = require('../../prisma/client');

/**
 * Company taxation is ON only when a tax profile exists and taxEnabled is true.
 * Matches POS / Tax Compliance toggle behavior (unconfigured = off).
 */
async function isCompanyTaxEnabled(companyId) {
  if (!companyId) return false;
  const profile = await prisma.companyTaxProfile.findUnique({
    where: { companyId },
    select: { taxEnabled: true }
  });
  return Boolean(profile?.taxEnabled);
}

/**
 * Zero out taxRate on line items when taxation is disabled for the company.
 */
function applyTaxGateToItems(items, taxOn) {
  if (taxOn) return items || [];
  return (items || []).map((item) => ({ ...item, taxRate: 0 }));
}

module.exports = { isCompanyTaxEnabled, applyTaxGateToItems };
