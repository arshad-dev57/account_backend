/**
 * Full sales flow for AF catalog items (Marcell / info@accountingfirm.com):
 * Sales Order → Delivery (confirm) → Invoice (post) → Payment received
 *
 * Run: node scripts/seed-sales-flow-af.js
 */
const path = require('path');
process.chdir(path.join(__dirname, '..'));

const prisma = require('../prisma/client');
const Order = require('../warehouse/models/Order');
const Delivery = require('../warehouse/models/Delivery');
const SalesInvoice = require('../warehouse/models/SalesInvoice');
const SalesPaymentReceived = require('../warehouse/models/SalesPaymentReceived');

const COMPANY_ID = '67b24486-211b-4b1c-926f-df5d4086b38b';
const USER_ID = 'e21bb08e-cd71-4463-bdfe-c5df12b5e761';
const QTY = 5;

async function main() {
  const customer = await prisma.customer.findFirst({
    where: { companyId: COMPANY_ID, name: 'Alpha Foods Ltd' },
  });
  if (!customer) throw new Error('Customer Alpha Foods Ltd not found');

  const location = await prisma.location.findFirst({
    where: { companyId: COMPANY_ID, isDeleted: false },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
  });
  if (!location) throw new Error('No location found');

  const bank = await prisma.bankAccount.findFirst({
    where: { companyId: COMPANY_ID, accountName: 'HBL Current Account' },
  });
  if (!bank) throw new Error('HBL Current Account not found');

  const products = await prisma.product.findMany({
    where: { companyId: COMPANY_ID, sku: { startsWith: 'AF-' }, isActive: true },
    orderBy: { sku: 'asc' },
  });
  if (!products.length) throw new Error('No AF-* products found');

  console.log(
    `Products: ${products.length}, Customer: ${customer.name}, Location: ${location.name}`
  );

  // 1) Sales Order
  let subtotal = 0;
  let taxTotal = 0;
  const orderItems = products.map((p) => {
    const unitPrice = Number(p.sellingPrice || p.retailPrice || 0);
    const quantity = QTY;
    const line = unitPrice * quantity;
    const taxRate = Number(p.taxRate || 0);
    const taxAmount = (line * taxRate) / 100;
    subtotal += line;
    taxTotal += taxAmount;
    return {
      productId: p.id,
      productName: p.name,
      sku: p.sku,
      quantity,
      unitPrice,
      totalPrice: line + taxAmount,
      taxRate,
      taxAmount,
      discount: 0,
      weight: 0,
      weightUnit: p.stockUnitName === 'KG' ? 'KG' : 'KG',
    };
  });

  const grandTotal = subtotal + taxTotal;

  let order = await Order.create({
    customerName: customer.name,
    customerEmail: customer.email || null,
    customerPhone: customer.phone || null,
    customerType: 'Business',
    customerCompany: customer.name,
    orderDate: new Date(),
    expectedDeliveryDate: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
    items: orderItems,
    subtotal,
    taxTotal,
    discountTotal: 0,
    shippingCost: 0,
    grandTotal,
    totalItems: orderItems.length,
    orderType: 'Sales Order',
    orderStatus: 'Confirmed',
    fulfillmentStatus: 'Not Started',
    approvalStatus: 'Approved',
    paymentMethod: 'Bank Transfer',
    paymentStatus: 'Pending',
    priority: 'Medium',
    source: 'Manual',
    customerNotes: 'Auto-created sales flow for AF catalog items',
    internalNotes: 'Seeded sales order → delivery → invoice → payment',
    createdBy: USER_ID,
    companyId: COMPANY_ID,
    locationId: location.id,
  });

  await prisma.order.update({
    where: { id: order.id },
    data: {
      customerId: customer.id,
      approvedAt: new Date(),
      approvedBy: USER_ID,
    },
  });

  order = await prisma.order.findUnique({
    where: { id: order.id },
    include: { items: true },
  });
  console.log('Sales Order created:', order.orderNumber, 'total=', order.grandTotal);

  // 2) Delivery + confirm
  const delivery = await Delivery.create({
    salesOrderId: order.id,
    deliveryDate: new Date(),
    deliveryPerson: 'Dispatch Team',
    notes: `Delivery for ${order.orderNumber}`,
    items: order.items.map((item) => ({
      productId: item.productId,
      deliveredQuantity: item.quantity,
      notes: '',
    })),
    createdBy: USER_ID,
    companyId: COMPANY_ID,
    locationId: location.id,
  });
  console.log('Delivery created:', delivery.deliveryNumber);

  const confirmed = await Delivery.confirmDelivery(delivery.id, USER_ID);
  console.log('Delivery confirmed:', confirmed.deliveryStatus || confirmed.status);

  // 3) Invoice from delivery + post
  let invoice = await SalesInvoice.createFromDelivery(
    delivery.id,
    USER_ID,
    new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    'Net 30'
  );
  console.log('Invoice drafted:', invoice.invoiceNumber, 'total=', invoice.grandTotal);

  invoice = await SalesInvoice.postInvoice(invoice.id, USER_ID);
  console.log('Invoice posted:', invoice.invoiceNumber, 'status=', invoice.invoiceStatus);

  // 4) Receive full payment
  const posted = await prisma.salesInvoice.findUnique({ where: { id: invoice.id } });
  const payAmount = Number(posted.outstanding || posted.grandTotal || 0);

  const payment = await SalesPaymentReceived.receivePayment({
    customerId: customer.id,
    customerName: customer.name,
    amount: payAmount,
    paymentMethod: 'Bank Transfer',
    bankAccountId: bank.id,
    bankAccountName: bank.accountName,
    reference: `RCV-${posted.invoiceNumber}`,
    notes: `Full payment for ${posted.invoiceNumber}`,
    invoicePayments: [
      {
        invoiceId: posted.id,
        invoiceNumber: posted.invoiceNumber,
        amountPaid: payAmount,
      },
    ],
    userId: USER_ID,
    createdBy: USER_ID,
    companyId: COMPANY_ID,
    idempotencyKey: `seed-sales-af-${posted.invoiceNumber}`,
  });

  const finalInv = await prisma.salesInvoice.findUnique({ where: { id: invoice.id } });
  const finalOrder = await prisma.order.findUnique({ where: { id: order.id } });
  const finalDel = await prisma.delivery.findUnique({ where: { id: delivery.id } });

  console.log('\n=== DONE ===');
  console.log({
    salesOrder: finalOrder.orderNumber,
    orderStatus: finalOrder.orderStatus,
    delivery: finalDel.deliveryNumber,
    deliveryStatus: finalDel.deliveryStatus,
    invoice: finalInv.invoiceNumber,
    invoiceStatus: finalInv.invoiceStatus,
    paymentStatus: finalInv.paymentStatus,
    paidAmount: finalInv.paidAmount,
    outstanding: finalInv.outstanding,
    payment: payment.paymentNumber,
    amount: payment.amount,
    lineItems: products.length,
    qtyEach: QTY,
  });
}

main()
  .catch((err) => {
    console.error('FAILED:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
