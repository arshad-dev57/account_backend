function invoiceAmounts({ base, payments, additionalCharges }) {
  const cents = value => Math.round(value * 100);
  const tender = payments.reduce((sum, p) => sum + p.amount, 0);
  if (additionalCharges === undefined) {
    const grandTotal = Number(base.toFixed(2));
    return { grandTotal, paidAmount: tender, changeAmount: Number((tender - grandTotal).toFixed(2)) };
  }
  if (!additionalCharges || typeof additionalCharges !== 'object' || Array.isArray(additionalCharges)) {
    throw new Error('Invalid invoice charges');
  }
  let total = cents(base);
  const charges = {};
  for (const [key, value] of Object.entries(additionalCharges)) {
    if (!['shipping', 'packaging', 'adjustment'].includes(key) ||
        !Number.isFinite(value) || (key !== 'adjustment' && value < 0) ||
        !Number.isSafeInteger(cents(value)) || cents(value) / 100 !== value) {
      throw new Error('Invalid invoice charge');
    }
    charges[key] = value;
    total += cents(value);
  }
  let received = 0;
  let credit = 0;
  for (const payment of payments) {
    if (!Number.isFinite(payment.amount) || payment.amount < 0) throw new Error('Invalid payment');
    if (payment.paymentMethod === 'Credit') credit += cents(payment.amount);
    else received += cents(payment.amount);
  }
  if (!Number.isSafeInteger(total) || total < 0 || received + credit !== total) {
    throw new Error('Invoice total does not match payments and balance due');
  }
  return { grandTotal: total / 100, paidAmount: received / 100, changeAmount: 0, charges };
}

module.exports = { invoiceAmounts };
