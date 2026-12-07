/**
 * Full purchase flow for AF catalog items (Marcell / info@accountingfirm.com):
 * Requisition (quotation step) → PO → GRN confirm → Invoice (posted) → Payment
 *
 * Run: node scripts/seed-purchase-flow-af.js
 */
const path = require('path');
process.chdir(path.join(__dirname, '..'));

const prisma = require('../prisma/client');
const PurchaseRequisition = require('../warehouse/models/PurchaseRequisition');
const PurchaseOrder = require('../warehouse/models/PurchaseOrder');
const GoodsReceiving = require('../warehouse/models/GoodsReceiving');
const PurchaseInvoice = require('../warehouse/models/PurchaseInvoice');
const PurchasePaymentMake = require('../warehouse/models/PurchasePaymentMake');

const COMPANY_ID = '67b24486-211b-4b1c-926f-df5d4086b38b';
const USER_ID = 'e21bb08e-cd71-4463-bdfe-c5df12b5e761';
const QTY = 10;

async function main() {
  const supplier = await prisma.supplier.findFirst({
    where: { companyId: COMPANY_ID, name: 'Amir Chicken' },
  });
  if (!supplier) throw new Error('Supplier Amir Chicken not found');

  const location = await prisma.location.findFirst({
    where: { companyId: COMPANY_ID, isDeleted: false },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
  });
  if (!location) throw new Error('No location found');

  const bank = await prisma.bankAccount.findFirst({
    where: { companyId: COMPANY_ID, accountNumber: 'CASH-IN-HAND' },
  });
  if (!bank) throw new Error('Cash in Hand bank account not found');

  const products = await prisma.product.findMany({
    where: { companyId: COMPANY_ID, sku: { startsWith: 'AF-' }, isActive: true },
    orderBy: { sku: 'asc' },
  });
  if (!products.length) throw new Error('No AF-* products found');

  console.log(`Products: ${products.length}, Supplier: ${supplier.name}, Location: ${location.name}`);

  // 1) Requisition (purchase module has requisition, not quotation)
  const reqItems = products.map((p) => ({
    productId: p.id,
    productName: p.name,
    sku: p.sku,
    quantity: QTY,
    unit: p.stockUnitName || 'Pcs',
    estimatedUnitPrice: p.costPrice || 0,
  }));

  let requisition = await PurchaseRequisition.create({
    title: 'Opening stock purchase — catalog items',
    department: 'Kitchen',
    priority: 'Normal',
    suggestedSupplierId: supplier.id,
    notes: 'Auto-created purchase flow for current catalog items',
    status: 'Draft',
    items: reqItems,
    createdBy: USER_ID,
    companyId: COMPANY_ID,
    locationId: location.id,
  });
  console.log('Requisition created:', requisition.requisitionNumber);

  requisition = await PurchaseRequisition.submit(requisition.id, COMPANY_ID, USER_ID);
  console.log('Requisition submitted');

  requisition = await PurchaseRequisition.approve(requisition.id, COMPANY_ID, USER_ID);
  console.log('Requisition approved:', requisition.status);

  // 2) Purchase Order linked to requisition
  const poItems = products.map((p) => ({
    productId: p.id,
    productName: p.name,
    sku: p.sku,
    quantity: QTY,
    unitPrice: Number(p.costPrice || 0),
    discount: 0,
    taxRate: 0,
  }));

  const po = await PurchaseOrder.create({
    supplierId: supplier.id,
    purchaseRequisitionId: requisition.id,
    purchaseRequisitionNumber: requisition.requisitionNumber,
    orderDate: new Date(),
    expectedDeliveryDate: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
    items: poItems,
    notes: `Converted from ${requisition.requisitionNumber}`,
    status: 'Approved',
    createdBy: USER_ID,
    companyId: COMPANY_ID,
    locationId: location.id,
  });
  console.log('PO created:', po.orderNumber, 'total=', po.grandTotal);

  await prisma.purchaseRequisition.update({
    where: { id: requisition.id },
    data: { status: 'Converted', convertedAt: new Date(), updatedBy: USER_ID },
  });

  // 3) GRN + confirm (stock in)
  const poFull = await prisma.purchaseOrder.findUnique({
    where: { id: po.id },
    include: { items: true },
  });

  const grn = await GoodsReceiving.create({
    purchaseOrderId: po.id,
    purchaseOrderIds: [po.id],
    receivingDate: new Date(),
    receivedBy: 'Store Keeper',
    notes: `Received against ${po.orderNumber}`,
    items: poFull.items.map((item) => ({
      purchaseOrderItemId: item.id,
      receivingQuantity: item.quantity,
      notes: '',
    })),
    status: 'Draft',
    createdBy: USER_ID,
    companyId: COMPANY_ID,
    locationId: location.id,
  });
  console.log('GRN created:', grn.grnNumber);

  const confirmed = await GoodsReceiving.confirmReceiving(grn.id, USER_ID, COMPANY_ID);
  console.log('GRN confirmed:', confirmed.status);

  // 4) Invoice from GRN + auto-post
  const invoice = await PurchaseInvoice.createFromGRN({
    goodsReceivingId: grn.id,
    invoiceDate: new Date(),
    dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    paymentTerms: 'Net 30',
    supplierInvoiceNo: `SUP-${Date.now().toString().slice(-8)}`,
    notes: `Invoice for ${grn.grnNumber}`,
    createdBy: USER_ID,
    userId: USER_ID,
    companyId: COMPANY_ID,
    locationId: location.id,
    autoPost: true,
  });
  console.log(
    'Invoice created/posted:',
    invoice.invoiceNumber,
    'status=',
    invoice.invoiceStatus,
    'total=',
    invoice.grandTotal
  );

  // 5) Full payment
  const postedInvoice = await prisma.purchaseInvoice.findUnique({ where: { id: invoice.id } });
  const payAmount = Number(postedInvoice.outstanding || postedInvoice.grandTotal || 0);

  const payment = await PurchasePaymentMake.makePayment({
    supplierId: supplier.id,
    supplierName: supplier.name,
    amount: payAmount,
    paymentMethod: 'Cash',
    bankAccountId: bank.id,
    bankAccountName: bank.accountName,
    reference: `PAY-${po.orderNumber}`,
    notes: `Full payment for ${postedInvoice.invoiceNumber}`,
    invoicePayments: [
      {
        invoiceId: postedInvoice.id,
        invoiceNumber: postedInvoice.invoiceNumber,
        amountPaid: payAmount,
      },
    ],
    userId: USER_ID,
    createdBy: USER_ID,
    companyId: COMPANY_ID,
  });

  console.log('Payment created:', payment.paymentNumber, 'amount=', payment.amount);

  const finalInv = await prisma.purchaseInvoice.findUnique({ where: { id: invoice.id } });
  console.log('\n=== DONE ===');
  console.log({
    requisition: requisition.requisitionNumber,
    purchaseOrder: po.orderNumber,
    grn: confirmed.grnNumber || grn.grnNumber,
    invoice: finalInv.invoiceNumber,
    invoiceStatus: finalInv.invoiceStatus,
    paymentStatus: finalInv.paymentStatus,
    paidAmount: finalInv.paidAmount,
    outstanding: finalInv.outstanding,
    payment: payment.paymentNumber,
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
