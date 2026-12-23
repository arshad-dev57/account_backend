'use strict';

const { randomUUID } = require('crypto');
const prisma = require('../prisma/client');
const calc = require('../services/mfgCostingCalc');
const costing = require('../services/mfgCostingService');
const accounting = require('../services/mfgCostAccounting');

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function ok(res, data) {
  return res.json({ success: true, data });
}

function wrap(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      const status = error.status || error.statusCode || 500;
      if (status >= 500) console.error('[mfg-cost]', error);
      return fail(res, status, error.message || 'Production costing failed');
    }
  };
}

function audit(existing, entry) {
  const log = Array.isArray(existing) ? existing : [];
  return [...log, { ...entry, at: new Date().toISOString() }];
}

async function loadCost(companyId, id) {
  const row = await prisma.manufacturingProductionCost.findFirst({
    where: { id, companyId },
    include: { allocations: true }
  });
  if (!row) {
    const error = new Error('Production cost not found');
    error.status = 404;
    throw error;
  }
  return row;
}

async function resolveLinkedAmount(companyId, body) {
  if (body.linkedExpenseId) {
    const expense = await prisma.expense.findFirst({
      where: { id: String(body.linkedExpenseId), companyId }
    });
    if (!expense) throw Object.assign(new Error('Linked expense not found'), { status: 404 });
    if (!['Posted', 'Approved', 'Paid'].includes(String(expense.status))) {
      throw Object.assign(new Error('Only a posted expense can be linked to a Work Order'), { status: 400 });
    }
    if (!calc.expenseEligible(expense)) {
      throw Object.assign(new Error('Admin, marketing and selling expenses cannot be added to manufacturing inventory cost'), { status: 400 });
    }
    const duplicate = await prisma.manufacturingProductionCost.findFirst({
      where: {
        companyId,
        linkedExpenseId: expense.id,
        status: { not: 'Reversed' },
        ...(body.id ? { id: { not: body.id } } : {})
      }
    });
    if (duplicate) throw Object.assign(new Error('This expense is already linked to a production cost'), { status: 400 });
    return {
      amount: calc.money(expense.totalAmount || expense.amount),
      sourceType: 'expense',
      sourceId: expense.id,
      vendorId: expense.vendorId,
      vendorName: expense.vendorName || '',
      referenceNumber: expense.expenseNumber,
      expenseAccountId: expense.expenseAccountId,
      description: body.description || expense.description || expense.expenseType
    };
  }
  if (body.linkedPurchaseInvoiceId) {
    const invoice = await prisma.purchaseInvoice.findFirst({
      where: { id: String(body.linkedPurchaseInvoiceId), companyId }
    });
    if (!invoice) throw Object.assign(new Error('Linked purchase invoice not found'), { status: 404 });
    if (['Draft', 'Cancelled'].includes(String(invoice.invoiceStatus))) {
      throw Object.assign(new Error('Only a posted purchase invoice can be linked to a Work Order'), { status: 400 });
    }
    const duplicate = await prisma.manufacturingProductionCost.findFirst({
      where: {
        companyId,
        linkedPurchaseInvoiceId: invoice.id,
        status: { not: 'Reversed' },
        ...(body.id ? { id: { not: body.id } } : {})
      }
    });
    if (duplicate) throw Object.assign(new Error('This purchase invoice is already linked to a production cost'), { status: 400 });
    return {
      amount: calc.money(invoice.grandTotal || invoice.subtotal),
      sourceType: 'purchase_invoice',
      sourceId: invoice.id,
      vendorName: invoice.supplierName || '',
      referenceNumber: invoice.invoiceNumber,
      description: body.description || `Purchase invoice ${invoice.invoiceNumber}`
    };
  }
  const amount = calc.money(body.amount);
  if (!(amount > 0)) throw Object.assign(new Error('Amount must be greater than zero'), { status: 400 });
  return { amount, sourceType: 'manual', sourceId: null };
}

async function allocationTargets(companyId, body, primaryOrderId) {
  const ids = Array.isArray(body.workOrderIds) && body.workOrderIds.length
    ? body.workOrderIds.map(String)
    : [primaryOrderId].filter(Boolean);
  const orders = await prisma.manufacturingProductionOrder.findMany({
    where: { companyId, id: { in: ids }, status: { not: 'Cancelled' } }
  });
  if (orders.length !== ids.length) {
    throw Object.assign(new Error('One or more selected Work Orders are missing or cancelled'), { status: 400 });
  }
  const targets = [];
  for (const order of orders) {
    const { snapshot } = await costing.buildWorkOrderCosting(prisma, companyId, order.id, { persist: false });
    targets.push({
      id: order.id,
      quantity: Number(order.plannedQuantity || 0),
      labourHours: snapshot.labourHours,
      machineHours: snapshot.machineHours,
      percent: body.manualPercents?.[order.id]
    });
  }
  return targets;
}

const getOrderCosting = wrap(async (req, res) => {
  const { snapshot } = await costing.buildWorkOrderCosting(prisma, req.user.companyId, req.params.id, { persist: true });
  const costs = await prisma.manufacturingProductionCost.findMany({
    where: {
      companyId: req.user.companyId,
      OR: [
        { productionOrderId: req.params.id },
        { allocations: { some: { productionOrderId: req.params.id } } }
      ]
    },
    include: { allocations: true },
    orderBy: { createdAt: 'desc' }
  });
  return ok(res, { ...snapshot, productionCosts: costs });
});

const previewReceipt = wrap(async (req, res) => {
  const qty = Number(req.query.quantity || req.body?.quantity || 0);
  const preview = await costing.receiptPreview(prisma, req.user.companyId, req.params.id, qty);
  return ok(res, {
    quantity: qty,
    unitCost: preview.allocation.unitCost,
    receiptCost: preview.allocation.amount,
    rule: preview.allocation.rule,
    actualCost: preview.snapshot.actualCost,
    goodQuantity: preview.snapshot.goodQuantity,
    warnings: preview.snapshot.warnings,
    incomplete: preview.snapshot.incomplete,
    breakdown: preview.snapshot.breakdown
  });
});

const listCosts = wrap(async (req, res) => {
  const rows = await prisma.manufacturingProductionCost.findMany({
    where: {
      companyId: req.user.companyId,
      ...(req.params.id
        ? {
            OR: [
              { productionOrderId: req.params.id },
              { allocations: { some: { productionOrderId: req.params.id } } }
            ]
          }
        : {})
    },
    include: { allocations: true },
    orderBy: { createdAt: 'desc' }
  });
  return ok(res, rows);
});

const createCost = wrap(async (req, res) => {
  const companyId = req.user.companyId;
  const userId = req.user.id;
  const orderId = req.params.id;
  const order = await prisma.manufacturingProductionOrder.findFirst({ where: { id: orderId, companyId } });
  if (!order) return fail(res, 404, 'Work Order not found');
  if (['Cancelled', 'Closed'].includes(order.status)) return fail(res, 400, 'Cannot add cost to a cancelled or closed Work Order');
  const category = String(req.body?.category || '');
  if (!calc.PRODUCTION_CATEGORIES.includes(category)) return fail(res, 400, 'Choose a production cost category');
  const linked = await resolveLinkedAmount(companyId, req.body || {});
  const treatment = req.body?.treatment === 'allocated' ? 'allocated' : 'direct';
  const basis = ['quantity', 'labour_hours', 'machine_hours', 'manual'].includes(req.body?.allocationBasis)
    ? req.body.allocationBasis
    : 'quantity';
  const targets = await allocationTargets(companyId, { ...req.body, workOrderIds: treatment === 'direct' ? [orderId] : req.body?.workOrderIds }, orderId);
  const allocations = calc.allocateAdditionalCost({
    amount: linked.amount,
    basis: treatment === 'direct' ? 'quantity' : basis,
    targets: treatment === 'direct' ? [{ id: orderId, quantity: 1 }] : targets,
    manualPercents: req.body?.manualPercents
  });
  const row = await prisma.manufacturingProductionCost.create({
    data: {
      id: randomUUID(),
      companyId,
      productionOrderId: orderId,
      category,
      description: linked.description || req.body?.description || '',
      amount: linked.amount,
      postingDate: req.body?.postingDate ? new Date(req.body.postingDate) : new Date(),
      vendorId: linked.vendorId || req.body?.vendorId || null,
      vendorName: linked.vendorName || req.body?.vendorName || '',
      referenceNumber: linked.referenceNumber || req.body?.referenceNumber || '',
      attachmentUrl: req.body?.attachmentUrl || '',
      treatment,
      allocationBasis: basis,
      status: 'Draft',
      sourceType: linked.sourceType,
      sourceId: linked.sourceId,
      linkedExpenseId: req.body?.linkedExpenseId || null,
      linkedPurchaseInvoiceId: req.body?.linkedPurchaseInvoiceId || null,
      createdBy: userId,
      auditLog: audit([], { action: 'created', by: userId }),
      allocations: {
        create: allocations.map((item) => ({
          id: randomUUID(),
          companyId,
          productionOrderId: item.productionOrderId,
          basisValue: item.basisValue,
          percent: item.percent,
          amount: item.amount
        }))
      }
    },
    include: { allocations: true }
  });
  return ok(res, row);
});

const postCost = wrap(async (req, res) => {
  const companyId = req.user.companyId;
  const userId = req.user.id;
  const cost = await loadCost(companyId, req.params.costId);
  if (cost.status === 'Posted') return ok(res, cost);
  if (cost.status === 'Reversed') return fail(res, 400, 'A reversed production cost cannot be posted again');
  const posted = await prisma.$transaction(async (tx) => {
    let expenseAccountId = null;
    if (cost.linkedExpenseId) {
      const expense = await tx.expense.findFirst({ where: { id: cost.linkedExpenseId, companyId } });
      expenseAccountId = expense?.expenseAccountId || null;
    }
    for (const allocation of cost.allocations) {
      const order = await tx.manufacturingProductionOrder.findFirst({
        where: { id: allocation.productionOrderId, companyId }
      });
      if (!order || order.status === 'Cancelled') {
        throw Object.assign(new Error('Cannot post cost to a cancelled Work Order'), { status: 400 });
      }
      await accounting.postAbsorption(tx, {
        companyId,
        userId,
        productionOrderId: order.id,
        productionKey: order.orderNumber || order.id,
        amount: allocation.amount,
        kind: cost.linkedExpenseId || cost.linkedPurchaseInvoiceId ? 'additional' : 'additional',
        sourceType: 'production-cost',
        sourceId: cost.id,
        postingKey: `prod-cost:${cost.id}:${order.id}`,
        description: `Production cost ${cost.category} for ${order.orderNumber}`,
        expenseAccountId,
        postingDate: cost.postingDate
      });
      await costing.buildWorkOrderCosting(tx, companyId, order.id, { persist: true });
      await costing.trueUpReceivedGoods(tx, companyId, userId, order.id);
    }
    return tx.manufacturingProductionCost.update({
      where: { id: cost.id },
      data: {
        status: 'Posted',
        postedBy: userId,
        postedAt: new Date(),
        auditLog: audit(cost.auditLog, { action: 'posted', by: userId })
      },
      include: { allocations: true }
    });
  });
  return ok(res, posted);
});

const reverseCost = wrap(async (req, res) => {
  const companyId = req.user.companyId;
  const userId = req.user.id;
  const cost = await loadCost(companyId, req.params.costId);
  if (cost.status === 'Reversed') return ok(res, cost);
  if (cost.status !== 'Posted') return fail(res, 400, 'Only a posted production cost can be reversed');
  const reversed = await prisma.$transaction(async (tx) => {
    for (const allocation of cost.allocations) {
      await accounting.reverseAbsorption(tx, {
        companyId,
        userId,
        postingKey: `prod-cost:${cost.id}:${allocation.productionOrderId}`,
        description: `Reversal of production cost ${cost.referenceNumber || cost.id}`
      });
      await costing.buildWorkOrderCosting(tx, companyId, allocation.productionOrderId, { persist: true });
      await costing.trueUpReceivedGoods(tx, companyId, userId, allocation.productionOrderId);
    }
    return tx.manufacturingProductionCost.update({
      where: { id: cost.id },
      data: {
        status: 'Reversed',
        reversedBy: userId,
        reversedAt: new Date(),
        auditLog: audit(cost.auditLog, { action: 'reversed', by: userId, reason: req.body?.reason || '' })
      },
      include: { allocations: true }
    });
  });
  return ok(res, reversed);
});

const lookupSources = wrap(async (req, res) => {
  const companyId = req.user.companyId;
  const q = String(req.query.q || '').trim();
  const expenses = await prisma.expense.findMany({
    where: {
      companyId,
      status: { in: ['Posted', 'Approved', 'Paid'] },
      ...(q
        ? {
            OR: [
              { expenseNumber: { contains: q, mode: 'insensitive' } },
              { description: { contains: q, mode: 'insensitive' } },
              { vendorName: { contains: q, mode: 'insensitive' } }
            ]
          }
        : {})
    },
    take: 20,
    orderBy: { date: 'desc' },
    select: {
      id: true,
      expenseNumber: true,
      expenseType: true,
      description: true,
      totalAmount: true,
      amount: true,
      vendorName: true,
      status: true,
      date: true
    }
  });
  const invoices = await prisma.purchaseInvoice.findMany({
    where: {
      companyId,
      invoiceStatus: { notIn: ['Draft', 'Cancelled'] },
      ...(q
        ? {
            OR: [
              { invoiceNumber: { contains: q, mode: 'insensitive' } },
              { supplierName: { contains: q, mode: 'insensitive' } }
            ]
          }
        : {})
    },
    take: 20,
    orderBy: { invoiceDate: 'desc' },
    select: {
      id: true,
      invoiceNumber: true,
      supplierName: true,
      grandTotal: true,
      invoiceStatus: true,
      invoiceDate: true
    }
  });
  return ok(res, {
    expenses: expenses.filter(calc.expenseEligible),
    purchaseInvoices: invoices
  });
});

module.exports = {
  getOrderCosting,
  previewReceipt,
  listCosts,
  createCost,
  postCost,
  reverseCost,
  lookupSources
};
