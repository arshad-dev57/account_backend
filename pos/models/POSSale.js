const loyalty = require('./loyaltyRule');
const { packagedSaleUnit, sameSaleUnit, returnSignature } = require('./saleUnits');
const { invoiceAmounts } = require('./invoiceAmounts');

const prisma = require('../../prisma/client');
const { randomUUID } = require('crypto');
const { getOrCreateCashAccount } = require('../../utils/cashAccountHelper');
const { recordStockMovement, restoreFifoIssues } = require('../../warehouse/services/stockPostingService');
const { getFifoCutover } = require('../../warehouse/services/fifoPostingService');
const BalanceCalculator = require('../../utils/balanceCalculator');
const {

  adjustLocationStock,
} = require('../../warehouse/services/locationService');
const {

  resolveProductUom,
  normalizeSalesQty,
  toBaseQty,
} = require('../../warehouse/services/productUomService');
const { toNumber, roundTo } = require('../../warehouse/services/inventoryMath');
const {
  findOrCreateInventoryAccount,
} = require('../../warehouse/services/stockAccountingService');
/** Use terminal warehouse only when explicitly set — never force a default warehouse. */
async function resolveSaleLocationId(tx, { companyId, terminalId, locationIdInput }) {
  const explicit = String(locationIdInput || '').trim() || null;
  if (explicit) return explicit;
  if (!terminalId) return null;
  const terminal = await tx.pOSTerminal.findFirst({
    where: { id: terminalId, companyId },
    select: { locationId: true },
  });

  return terminal?.locationId || null;
}

function generatePOSInvoiceNumber() {
  const d = new Date();
  const ts = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `POS-${ts}-${Math.floor(Math.random() * 100000).toString().padStart(5, '0')}`;
}

function generateReturnNumber() {
  return `RET-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
}

function generateJENumber() {
  return `JE-POS-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
}

async function findOrCreateCashAccount(tx, companyId, userId) {
  return getOrCreateCashAccount(userId, companyId, tx);
}

async function findOrCreateBankAccount(tx, companyId, userId) {
  let acc = await tx.chartOfAccount.findFirst({
    where: { companyId, isActive: true, OR: [{ code: '1110' }, { name: { contains: 'Bank', mode: 'insensitive' } }] }
  });
  if (!acc) {
    acc = await tx.chartOfAccount.create({ data: { code: '1110', name: 'Bank Account', type: 'Asset', parentAccount: 'Current Assets', openingBalance: 0, currentBalance: 0, balanceType: 'Debit', description: 'Bank account', isActive: true, createdBy: userId, companyId } });
  }
  return acc;
}
async function findOrCreateSalesRevenueAccount(tx, companyId, userId) {
  let acc = await tx.chartOfAccount.findFirst({
    where: { companyId, isActive: true, OR: [{ code: '4000' }, { name: { contains: 'Sales Revenue', mode: 'insensitive' } }, { name: { contains: 'Revenue', mode: 'insensitive' } }] }
  });
  if (!acc) {
    acc = await tx.chartOfAccount.create({ data: { code: '4000', name: 'Sales Revenue', type: 'Revenue', parentAccount: 'Operating Revenue', openingBalance: 0, currentBalance: 0, balanceType: 'Credit', description: 'Sales Revenue', isActive: true, createdBy: userId, companyId } });
  }
  return acc;
}

async function findOrCreateCOGSAccount(tx, companyId, userId) {
  let acc = await tx.chartOfAccount.findFirst({
    where: { companyId, isActive: true, OR: [{ code: '5000' }, { name: { contains: 'Cost of Goods', mode: 'insensitive' } }, { name: { contains: 'COGS', mode: 'insensitive' } }] }
  });
  if (!acc) {
    acc = await tx.chartOfAccount.create({ data: { code: '5000', name: 'Cost of Goods Sold', type: 'Expense', parentAccount: 'Cost of Sales', openingBalance: 0, currentBalance: 0, balanceType: 'Debit', description: 'Cost of Goods Sold', isActive: true, createdBy: userId, companyId } });
  }
  return acc;
}

async function findOrCreateCustomerCreditAccount(tx, companyId, userId) {
  let acc = await tx.chartOfAccount.findFirst({
    where: {
      companyId,
      isActive: true,
      OR: [
        { code: '2150' },
        { name: { contains: 'Store Credit', mode: 'insensitive' } },
        { name: { contains: 'Customer Credit', mode: 'insensitive' } },
      ],
    },
  });

  if (!acc) {
    acc = await tx.chartOfAccount.create({
      data: {
        code: '2150',
        name: 'Customer Store Credit',
        type: 'Liability',
        parentAccount: 'Current Liabilities',
        openingBalance: 0,
        currentBalance: 0,
        balanceType: 'Credit',
        description: 'POS store credit owed to customers',
        isActive: true,
        createdBy: userId,
        companyId,
      },
    });
  }
  return acc;
}

async function resolveDebitAccountForPayment(tx, companyId, userId, paymentMethod) {
  const method = (paymentMethod || 'Cash').toLowerCase();
  if (method === 'cash') return findOrCreateCashAccount(tx, companyId, userId);
  if (['card', 'bank', 'bank transfer', 'mobile wallet', 'cheque'].includes(method)) return findOrCreateBankAccount(tx, companyId, userId);
  if (method.includes('store credit') || method.includes('credit')) {
    return findOrCreateCustomerCreditAccount(tx, companyId, userId);
  }
  return findOrCreateCashAccount(tx, companyId, userId);
}

class POSSaleModel {

  static async updateSale({ saleId, companyId, createdBy, input }) {
    const { items, payments, discountTotal, taxTotal, additionalCharges, customerId } = input;
    if (!Array.isArray(items) || !items.length || items.some(i =>
      !i || !Number.isFinite(i.quantity) || i.quantity <= 0 ||
      !Number.isFinite(i.unitPrice) || i.unitPrice < 0 || !String(i.productName || '').trim() ||
      !Number.isFinite(i.conversionFactor ?? 1) || (i.conversionFactor ?? 1) <= 0
    ) || !Array.isArray(payments) || !payments.length ||
      payments.some(p => !p || !String(p.paymentMethod || '').trim()) ||
      !Number.isFinite(discountTotal) || discountTotal < 0 ||
      !Number.isFinite(taxTotal) || taxTotal < 0 || !additionalCharges) {
      throw new Error('Invalid sale items, payments or totals');
    }
    return prisma.$transaction(async tx => {
      const old = await tx.pOSSale.findFirst({
        where: { id: saleId, companyId },
        include: { items: true, returns: true, shift: true, journalEntry: { include: { lines: true } } },
      });
      if (!old || old.status !== 'Completed' || old.invoiceId || old.orderId ||
          old.returns.length || !old.journalEntry?.lines?.length || old.journalEntry.status !== 'Posted') {
        throw new Error('Only completed, unconverted sales without returns can be edited');
      }
      if (old.shift.status !== 'Open') throw new Error('This shift has closed');
      if (old.updatedAt.getTime() !== Date.parse(input.expectedUpdatedAt)) {
        throw new Error('Sale changed. Refresh from cloud before editing.');
      }
      if (customerId && !await tx.customer.findFirst({ where: { id: customerId, companyId } })) {
        throw new Error('Customer not found');
      }
      const { normalizeItemType } = require('../services/recipeStockService');
      const ids = [...new Set([...old.items, ...items].map(i => i.productId).filter(Boolean))];
      const products = await tx.product.findMany({ where: { id: { in: ids }, companyId } });
      if (products.length !== ids.length || products.some(p => p.isBatchManaged || p.isExpiryManaged ||
          normalizeItemType(p.itemType) === 'MENU_ITEM')) {
        throw new Error('Cannot revise missing products, recipes or batch-managed stock');
      }
      if (old.items.some(i => i.taxRate || i.batchNumber)) throw new Error('Cannot revise item-level taxes or batches');
      // Reverse and repost in one transaction. A failed validation rolls back both.
      await POSSaleModel.voidSale({ saleId, companyId, createdBy, reason: 'Updating sale' }, tx, old.journalEntry.lines);
      const result = await POSSaleModel.completeSale({
        id: old.id, companyId, createdBy, terminalId: old.terminalId, shiftId: old.shiftId,
        customerId, customerName: input.customerName, customerPhone: input.customerPhone,
        customerEmail: customerId && customerId === old.customerId ? old.customerEmail : null,
        items: items.map(i => ({
          productId: i.productId, productName: i.productName, sku: i.sku,
          notes: i.description ?? i.notes,
          unitName: i.unitName, stockUnitName: i.stockUnitName, productUnitId: i.productUnitId,
          conversionFactor: i.conversionFactor, allowFractionalQty: i.allowFractionalQty,
          quantity: i.quantity, unitPrice: i.unitPrice, discountPct: i.discountPct, discount: i.discountPct,
        })),
        payments, discountTotal, taxTotal, additionalCharges, notes: input.notes,
        invoiceDetails: input.invoiceDetails || {}, isOffline: old.isOffline, offlineCreatedAt: old.offlineCreatedAt,
        salesPersonId: old.salesPersonId, commissionPercent: old.commissionPercent, allowMissingSalesAgent: true,
      }, tx, old);
      if (result.sale.grandTotal !== input.grandTotal || result.sale.items.length !== items.length ||
          result.sale.subtotal < discountTotal ||
          result.sale.fiscalYearId !== old.fiscalYearId) throw new Error('Invoice totals, items or fiscal year changed');
      return result.sale;
    }, { isolationLevel: 'Serializable', timeout: 30000 });
  }

  static async completeSale(data, existingTx, revision = null) {
    const {
      id, shiftId, terminalId, customerId, customerName, customerEmail, customerPhone,
      items, payments, discountTotal = 0, taxTotal = 0, notes,
      companyId, createdBy, isOffline = false, offlineCreatedAt = null,
      locationId: locationIdInput,
      skipStockChecks = false,
      restaurantOrderId = null,
      orderId = null,
      salesPersonId = null,
      commissionPercent: commissionPercentOverride,
      allowMissingSalesAgent = false,
    } = data;
    const linkedRestaurantOrderId = restaurantOrderId || orderId || null;

    if (id && !revision) {
      const removed = await (existingTx || prisma).pOSBinEntry.findUnique({
        where: { companyId_kind_entityId: { companyId, kind: 'sales', entityId: id } },
      });
      if (removed) throw new Error('This sale was moved to Bin.');

      const existing = await (existingTx || prisma).pOSSale.findFirst({
        where: { id, companyId },
        include: { items: true, payments: true },
      });
      if (existing) {
        return { sale: existing, journalEntry: null, duplicate: true };
      }
    }

    const taxProfile = await (existingTx || prisma).companyTaxProfile.findUnique({ where: { companyId } }).catch(() => null);
    const taxOn = Boolean(taxProfile?.taxEnabled);

    let subtotal = 0;
    const processedItems = [];
    for (const item of items) {
      const isCustom = Boolean(item.isCustom) || !item.productId || String(item.productId).startsWith('custom-');
      if (!isCustom && !item.productId) continue;
      if (!String(item.productName || '').trim()) continue;

      const draftUom = resolveProductUom({
        stockUnitName: item.stockUnitName || item.unitName || 'Pcs',
        salesUnitName: item.unitName || item.salesUnitName || item.stockUnitName || 'Pcs',
        salesConversionFactor: item.conversionFactor ?? item.salesConversionFactor ?? 1,
        allowFractionalQty: item.allowFractionalQty,
      });
      const quantity = normalizeSalesQty(item.quantity, draftUom);
      if (quantity <= 0) continue;
      const conversionFactor = draftUom.salesFactor > 0 ? draftUom.salesFactor : 1;
      const baseQuantity = roundTo(quantity * conversionFactor, 6);
      const unitName = String(item.unitName || draftUom.salesUnit || 'Pcs').trim() || 'Pcs';

      const lineTotal = parseFloat((quantity * item.unitPrice).toFixed(2));
      const discountPct = data.additionalCharges !== undefined ? Number(item.discountPct ?? 0) : item.discount;
      if (data.additionalCharges !== undefined && (!Number.isFinite(discountPct) || discountPct < 0 || discountPct > 100)) {
        throw new Error('Invalid item discount');
      }
      const discountAmt = discountPct ? parseFloat((lineTotal * discountPct / 100).toFixed(2)) : 0;
      const taxableAmt = lineTotal - discountAmt;
      const pricing = String(item.pricingModel || item.taxType || 'exclusive').toLowerCase();
      const inclusive = taxOn && pricing.includes('inclusive');
      let taxAmount = 0;
      if (taxOn && item.taxRate) {
        if (inclusive) {
          const divisor = 1 + item.taxRate / 100;
          taxAmount = parseFloat((taxableAmt - taxableAmt / divisor).toFixed(2));
        } else {
          taxAmount = parseFloat((taxableAmt * item.taxRate / 100).toFixed(2));
        }
      }
      const finalLineTotal = inclusive
        ? parseFloat(taxableAmt.toFixed(2))
        : parseFloat((taxableAmt + taxAmount).toFixed(2));
      // Mobile invoice subtotals already include line discounts. The separate
      // discountTotal applies once to the entire order.
      subtotal += data.additionalCharges === undefined
        ? lineTotal
        : quantity * item.unitPrice * (1 - discountPct / 100);
      processedItems.push({
        ...item,
        quantity,
        unitName,
        baseQuantity,
        conversionFactor,
        isCustom,
        productId: isCustom ? null : item.productId,
        sku: isCustom ? (item.sku || 'CUSTOM') : (item.sku || ''),
        productName: String(item.productName || 'Custom item').trim(),
        lineTotal: finalLineTotal,
        taxAmount,
        discountAmount: discountAmt,
        inclusive,
      });
    }

    if (data.additionalCharges !== undefined) subtotal = Math.round(subtotal * 100) / 100;
    const anyInclusive = processedItems.some((i) => i.inclusive);
    const appliedTaxTotal = taxOn ? taxTotal : 0;
    const { grandTotal, paidAmount, changeAmount, charges } = invoiceAmounts({
      base: subtotal - discountTotal + (anyInclusive ? 0 : appliedTaxTotal),
      payments,
      additionalCharges: data.additionalCharges,
    });



    const run = async (tx) => {
      const cutover = await getFifoCutover(tx, companyId, { lock: true });
      const serial = require('./invoiceSerial');
      if (!revision) await serial.lockSerial(tx,companyId);
      if (id && !revision) {
        const existing = await tx.pOSSale.findFirst({ where: { id, companyId }, include: { items: true, payments: true } });
        if (existing) return { sale: existing, journalEntry: null, duplicate: true };
      }
      const invoiceNumber = revision?.invoiceNumber ||
        (await serial.invoiceSerial(tx,companyId,createdBy,'allocate')).preview;
      const locationId = await resolveSaleLocationId(tx, {
        companyId,
        terminalId,
        locationIdInput,
      });

      let restaurantStockAlreadyDeducted = false;
      if (linkedRestaurantOrderId) {
        const restOrder = await tx.restaurantOrder.findFirst({
          where: { id: linkedRestaurantOrderId, companyId },
          select: { id: true, stockDeductedAt: true },
        });
        if (restOrder?.stockDeductedAt) {
          restaurantStockAlreadyDeducted = true;
        }
      }

      const {
        normalizeItemType,
        deductLineStock,
      } = require('../services/recipeStockService');

      let totalCOGS = 0;
      for (const item of processedItems) {
        if (item.isCustom || !item.productId) continue;
        const product = await tx.product.findFirst({
          where: { id: item.productId, companyId, isActive: true }
        });
        if (!product) {
          // Mobile menu items stay on the device. Keep the sale (name, qty, price)
          // so other POS devices can fetch it, without touching cloud inventory.
          if (!cutover && (skipStockChecks || isOffline)) {
            const inactive = await tx.product.findFirst({
              where: { id: item.productId, companyId, isActive: false },
              select: { id: true },
            });
            if (inactive) throw new Error(`Product is inactive: ${item.productName || item.productId}`);
            item.isCustom = true;
            item.productId = null;
            item.productUnitId = null;
            item.baseQuantity = item.baseQuantity || item.quantity;
            continue;
          }
          throw new Error(`Product not found or inactive: ${item.productName || item.productId}`);
        }

        const itemType = normalizeItemType(product.itemType);

        if (
          restaurantStockAlreadyDeducted ||
          product.trackInventory === false ||
          itemType === 'MENU_ITEM'
        ) {

          if (
            !restaurantStockAlreadyDeducted &&
            itemType === 'MENU_ITEM' &&
            !skipStockChecks
          ) {
            try {
              await deductLineStock(tx, {
                companyId,
                locationId,
                product,
                quantity: toNumber(item.quantity, 0),
                reference: cutover ? invoiceNumber : `pos:${id || 'sale'}`,
                movementType: 'RESTAURANT_SALE',
                reason: 'POS direct sale (menu recipe)',
                userId: createdBy,
              });
            } catch (e) {
              if (cutover) throw e;
              if (e.statusCode === 400) throw e;
              throw e;
            }
          }
          item.baseQuantity = 0;
          item.conversionFactor = toNumber(item.conversionFactor, 1) || 1;
          item.unitName = String(item.unitName || product.salesUnitName || product.stockUnitName || 'Pcs').trim();
          continue;
        }

        if (restaurantStockAlreadyDeducted) {
          item.baseQuantity = 0;
          continue;
        }
 
        const {
          ensureProductUnits,
          findUnitInList,
          toBaseQuantity,
        } = require('../../warehouse/services/productUnitService');
        const { allocateFefo } = require('../../warehouse/services/productBatchService');

        const units = await ensureProductUnits(tx, product);
        const uom = resolveProductUom(product);
        const selectedUnit = packagedSaleUnit(units, item, uom) ?? findUnitInList(units, {
          productUnitId: item.productUnitId,
          unitName: item.unitName || item.salesUnitName,
          forSale: true,
        });
        const factor = toNumber(
          item.conversionFactor ?? selectedUnit?.conversionFactor ?? uom.salesFactor,
          uom.salesFactor
        ) > 0
          ? toNumber(
              item.conversionFactor ?? selectedUnit?.conversionFactor ?? uom.salesFactor,
              uom.salesFactor
            )
          : uom.salesFactor;
        const salesQty = normalizeSalesQty(item.quantity, {
          ...uom,
          salesUnit: selectedUnit?.unitName || item.unitName || uom.salesUnit,
          salesFactor: factor,
          allowFractional: uom.allowFractional || Boolean(product.allowFractionalQty),
        });
        const baseQty = toBaseQuantity(salesQty, factor);
        item.quantity = salesQty;
        item.baseQuantity = baseQty;
        item.conversionFactor = factor;
        item.productUnitId = selectedUnit ? selectedUnit.id : item.productUnitId || null;
        item.unitName = String(
          selectedUnit?.unitName || item.unitName || uom.salesUnit || product.stockUnitName || 'Pcs'
        ).trim();

        const adj = await adjustLocationStock(tx, {
          companyId,
          productId: product.id,
          locationId,
          delta: -baseQty,
          checkAvailable: Boolean(cutover) || !skipStockChecks,
          allowNegative: !cutover && skipStockChecks,
          fifoAuthorized: Boolean(cutover),
          absorbLegacyStock: !cutover,
          productName: product.name,
        });

        let batchAllocations = [];
        if ((product.isBatchManaged || product.isExpiryManaged) && locationId && !skipStockChecks) {
          batchAllocations = await allocateFefo(tx, {
            companyId,
            productId: product.id,
            locationId,
            baseQty,
            checkAvailable: true,
            productName: product.name,
          });
          if (batchAllocations.length === 1) {
            item.batchNumber = batchAllocations[0].batchNumber;
          }
        }

        await recordStockMovement(tx, {
          productId: product.id,
          productName: product.name,
          type: 'stock_out',
          movementType: 'SALES_DELIVERY',
          quantity: salesQty,
          enteredQuantity: salesQty,
          delta: -baseQty,
          fifo: { kind: 'issue' },
          conversionFactor: factor,
          productUnitId: item.productUnitId,
          uom: item.unitName,
          unitCost: product.costPrice,
          batchNumber: item.batchNumber || batchAllocations[0]?.batchNumber || null,
          reason: 'POS Sale',
          customerName: customerName || 'Walk-in',
          reference: invoiceNumber,
          notes: `POS Sale — ${invoiceNumber} (${salesQty} ${item.unitName} = ${baseQty} ${uom.stockUnit})${
            batchAllocations.length
              ? ` batches=${batchAllocations.map((b) => `${b.batchNumber}:${b.qty}`).join(',')}`
              : ''
          }`,
          createdBy,
          companyId,
          locationId: locationId || null,
        }, adj, cutover);

        // COGS uses cost per stock/base unit × base qty
        if (!cutover) totalCOGS += toNumber(product.averageCost ?? product.costPrice) * baseQty;
      }
      totalCOGS = roundTo(totalCOGS, 2);
      const revenueAcc = await findOrCreateSalesRevenueAccount(tx, companyId, createdBy);
      const cogsAcc = await findOrCreateCOGSAccount(tx, companyId, createdBy);
      const inventoryAcc = await findOrCreateInventoryAccount(tx, companyId, createdBy);

      const jeLines = [];
      for (const pmt of payments) {
        const debitAcc = await resolveDebitAccountForPayment(tx, companyId, createdBy, pmt.paymentMethod);
        jeLines.push({ accountId: debitAcc.id, accountName: debitAcc.name, accountCode: debitAcc.code, debit: pmt.amount, credit: 0 });
      }
      jeLines.push({ accountId: revenueAcc.id, accountName: revenueAcc.name, accountCode: revenueAcc.code, debit: 0, credit: grandTotal });
      // COGS entry
      if (!cutover) {
        jeLines.push({ accountId: cogsAcc.id, accountName: cogsAcc.name, accountCode: cogsAcc.code, debit: totalCOGS, credit: 0 });
        jeLines.push({ accountId: inventoryAcc.id, accountName: inventoryAcc.name, accountCode: inventoryAcc.code, debit: 0, credit: totalCOGS });
      }

      const journalEntry = await tx.journalEntry.create({
        data: {
          entryNumber: generateJENumber(),
          date: new Date(),
          description: `POS Sale ${invoiceNumber} — ${customerName || 'Walk-in'}`,
          reference: invoiceNumber,
          status: 'Posted',
          createdBy,
          postedBy: createdBy,
          postedAt: new Date(),
          companyId,
          lines: { create: jeLines }
        },
        include: { lines: true },
      });
      await BalanceCalculator.applyJournalLines(tx, journalEntry.lines || jeLines);
      
      const currentFiscalYear = await tx.fiscalYear.findFirst({
        where: { 
          companyId, 
          status: 'Open',
          startDate: { lte: new Date() },
          endDate: { gte: new Date() }
        }
      });

      const {
        resolveAgentCommission,
      } = require('../../services/salesAgentSettingsService');
      let commission;
      try {
        commission = await resolveAgentCommission({
          companyId,
          salesPersonId: salesPersonId || null,
          grandTotal,
          overridePercent: commissionPercentOverride,
          atDate: new Date(),
          client: tx,
        });
      } catch (agentErr) {
        // Offline sync / recovery: never block upload solely because agent wasn't on the ticket
        if (allowMissingSalesAgent || isOffline) {
          commission = {
            salesPerson: null,
            commissionPercent: 0,
            commissionAmount: 0,
          };
        } else {
          throw agentErr;
        }
      }

      const invoiceDetails = data.invoiceDetails && typeof data.invoiceDetails === 'object'
        ? { ...data.invoiceDetails } : {};
      delete invoiceDetails.earnedPoints;
      delete invoiceDetails.availablePoints;
      let loyaltyRule;
      if (customerId) {
        loyaltyRule = revision?.customerId
          ? revision.deviceInfo?.loyaltyRule ?? loyalty.defaultRule
          : await loyalty.companyRule(tx, companyId);
        const loyaltyEarn = loyalty.earnedPoints(grandTotal, loyaltyRule);
        // On edit, award only the delta over points already granted to this
        // same customer — otherwise every revision would double-count.
        const sameCustomer = revision != null && revision.customerId === customerId;
        const prevEffective = sameCustomer
          ? (revision.deviceInfo?.invoiceDetails?.earnedPoints ?? 0) - (revision.deviceInfo?.loyaltyPointsReturned ?? 0)
          : 0;
        const customer = await tx.customer.update({
          where: { id: customerId, companyId },
          select: { loyaltyPoints: true, outstandingBalance: true },
          data: {
            totalOrders: { increment: revision && sameCustomer ? 0 : 1 },
            totalSpent: { increment: revision && sameCustomer ? grandTotal - (revision.grandTotal ?? 0) : grandTotal },
            lastOrderDate: new Date(),
            loyaltyPoints: { increment: loyaltyEarn - prevEffective }
          }
        });
        invoiceDetails.earnedPoints = loyaltyEarn;
        invoiceDetails.availablePoints = customer.loyaltyPoints;
        invoiceDetails.previousBalance ??= customer.outstandingBalance;
      }
      const write = revision ? 'update' : 'create';
      const sale = await tx.pOSSale[write]({
        ...(revision && { where: { id: revision.id } }),
        data: {
          id: id || randomUUID(),
          invoiceNumber,
          shiftId,
          terminalId,
          customerId: customerId || null,
          customerName: customerName || 'Walk-in Customer',
          customerEmail: customerEmail || null,
          customerPhone: customerPhone || null,
          subtotal,
          discountTotal,
          taxTotal: appliedTaxTotal,
          grandTotal,
          paidAmount,
          changeAmount,
          notes: notes || null,
          ...( (charges || customerId || revision) && { deviceInfo: {
            ...(revision?.deviceInfo || {}),
            ...(charges && { additionalCharges: charges }),
            loyaltyRule: loyaltyRule ?? null,
            invoiceDetails,
          } }),
          salesPerson: commission.salesPerson?.name || null,
          salesPersonId: commission.salesPerson?.id || null,
          commissionPercent: commission.commissionPercent,
          commissionAmount: commission.commissionAmount,
          status: 'Completed',
          orderId: linkedRestaurantOrderId || null,
          journalEntryId: journalEntry.id,
          fiscalYearId: currentFiscalYear?.id || null,
          syncStatus: isOffline ? 'Completed' : 'Completed',
          isOffline,
          offlineCreatedAt: offlineCreatedAt ? new Date(offlineCreatedAt) : null,
          companyId,
          createdBy: revision?.createdBy || createdBy,
          items: {
            ...(revision && { deleteMany: {} }),
            create: processedItems.map(item => ({
              productId: item.productId || null,
              productName: item.productName,
              sku: item.sku || (item.isCustom ? 'CUSTOM' : ''),
              quantity: item.quantity,
              unitName: item.unitName || 'Pcs',
              baseQuantity: item.baseQuantity != null ? item.baseQuantity : item.quantity,
              conversionFactor: item.conversionFactor != null ? item.conversionFactor : 1,
              productUnitId: item.productUnitId || null,
              batchNumber: item.batchNumber || null,
              unitPrice: item.unitPrice,
              discount: item.discountPct ?? item.discount ?? 0,
              taxRate: item.taxRate || 0,
              taxAmount: item.taxAmount || 0,
              lineTotal: item.lineTotal,
              notes: item.description ?? item.notes ?? null
            }))
          },
          payments: {
            ...(revision && { deleteMany: {} }),
            create: payments.map(pmt => ({
              paymentMethod: pmt.paymentMethod,
              amount: pmt.amount,
              reference: pmt.reference || ''
            }))
          }
        },
        include: { items: true, payments: true }
      });
      await tx.pOSAuditLog.create({
        data: { action: 'Sale', details: `POS Sale ${invoiceNumber} — Total: ${grandTotal}`, companyId, createdBy }
      });

      return { sale, journalEntry };
    };
    return existingTx ? run(existingTx) : prisma.$transaction(run);
  }

  static async holdSale(data) {
    const { shiftId, terminalId, customerId, customerName, customerEmail, customerPhone,
      items, discountTotal = 0, taxTotal = 0, notes,
      companyId, createdBy } = data;

    let subtotal = 0;
    const processedItems = items.map(item => {
      const lineTotal = parseFloat((item.quantity * item.unitPrice).toFixed(2));
      subtotal += lineTotal;
      return { ...item, lineTotal, taxAmount: 0 };
    });
    const grandTotal = parseFloat((subtotal - discountTotal + taxTotal).toFixed(2));
    const invoiceNumber = generatePOSInvoiceNumber();
    return await prisma.pOSSale.create({
      data: {
        invoiceNumber,
        shiftId, terminalId,
        customerId: customerId || null,
        customerName: customerName || 'Walk-in Customer',
        customerEmail: customerEmail || null,
        customerPhone: customerPhone || null,
        subtotal, discountTotal, taxTotal, grandTotal,
        paidAmount: 0, changeAmount: 0,
        notes: notes || null,
        status: 'Held',
        companyId, createdBy,
        items: {
          create: processedItems.map(i => ({
            productId: i.productId, productName: i.productName, sku: i.sku || '',
            quantity: i.quantity, unitPrice: i.unitPrice, discount: i.discount || 0,
            taxRate: i.taxRate || 0, taxAmount: 0, lineTotal: i.lineTotal, notes: i.description ?? i.notes ?? null
          }))
        }
      },
      include: { items: true }
    });
  }
  static async processReturn(data, existingTx) {
    const { originalSaleId, returnItems, refundMethod, reason, approvedBy, companyId, createdBy, shiftId } = data;

    const run = async (tx) => {
      const cutover = await getFifoCutover(tx, companyId, { lock: true });
      const returnNumber = generateReturnNumber();
      const originalSale = await tx.pOSSale.findFirst({
        where: { id: originalSaleId, companyId },
        include: { items: true, returns:{include:{items:true}} }
      });
      if (!originalSale) throw new Error('Original POS sale not found');
      if (originalSale.status === 'Binned') throw new Error('Restore the sale from Bin before returning it');
      if (originalSale.status === 'Cancelled') throw new Error('Cannot return a voided sale');
      if (originalSale.status === 'Returned') throw new Error('Sale is already fully returned');
      const isStoreCredit = String(refundMethod || '').toLowerCase().includes('store credit');
      if (isStoreCredit && !originalSale.customerId) {
        throw new Error('Store credit requires a named customer on the original sale');
      }

      let subtotal = 0, grandTotal = 0, totalCOGS = 0;
      const priorReturns = originalSale.returns ?? [];
      const priorItems = priorReturns.flatMap(r => r.items);
      const returnItemsData = [];

      for (const ri of returnItems) {
        const origItem = originalSale.items.find(i => sameSaleUnit(i, ri));
        if (!origItem) throw new Error(`Product ${ri.productId} not in original sale`);

        // Use original sale unit / conversion so historical returns stay correct
        const factor = toNumber(origItem.conversionFactor, 1) > 0 ? toNumber(origItem.conversionFactor, 1) : 1;
        const unitName = String(origItem.unitName || 'Pcs').trim() || 'Pcs';
        const returnQty = normalizeSalesQty(ri.quantity, {
          salesUnit: unitName,
          salesFactor: factor,
          allowFractional: true,
          decimalPlaces: 3,
        });
        if (returnQty <= 0) continue;
        const alreadyReturned = [...priorItems,...returnItemsData].filter(i => sameSaleUnit(origItem,i)).reduce((n,i)=>n+i.quantity,0);
        if (alreadyReturned + returnQty > toNumber(origItem.quantity) + 1e-9) {
          throw new Error(`Return qty exceeds sold qty for product ${origItem.productName}`);
        }

        const lineTotal = parseFloat((returnQty * origItem.unitPrice).toFixed(2));
        subtotal += lineTotal;
        grandTotal += lineTotal;
        const baseQty = roundTo(returnQty * factor, 6);

        const product = await tx.product.findFirst({ where: { id: ri.productId, companyId } });

        if (product && cutover) {
          await restoreFifoIssues(tx, {
            companyId, productId: product.id, originalReference: originalSale.invoiceNumber,
            originalReason: 'POS Sale', quantity: baseQty, productName: product.name,
            createdBy, reference: returnNumber, reason: 'POS Return',
          });
        } else if (product) {
          const locationId = await resolveSaleLocationId(tx, {
            companyId,
            terminalId: originalSale.terminalId,
            locationIdInput: null,
          });
          const adj = await adjustLocationStock(tx, {
            companyId,
            productId: product.id,
            locationId,
            delta: baseQty,
          });
          totalCOGS += toNumber(product.averageCost ?? product.costPrice) * baseQty;

          await tx.stockMovement.create({
            data: {
              productId: product.id, productName: product.name,
              type: 'stock_in',
              movementType: 'SALES_RETURN',
              quantity: returnQty,
              enteredQuantity: returnQty,
              baseQuantity: baseQty,
              conversionFactor: factor,
              productUnitId: origItem.productUnitId || null,
              uom: unitName,
              previousStock: adj.previousLocationStock,
              newStock: adj.newLocationStock,
              unitCost: product.costPrice,
              totalValue: roundTo(product.costPrice * baseQty, 4),
              batchNumber: origItem.batchNumber || null,
              reason: 'POS Return', reference: originalSale.invoiceNumber,
              notes: `POS Return from ${originalSale.invoiceNumber} (${returnQty} ${unitName} = ${baseQty} base)`,
              createdBy, companyId,
              locationId: locationId || null,
            }
          });
        }
        returnItemsData.push({
          productId: ri.productId,
          quantity: returnQty,
          unitName,
          baseQuantity: baseQty,
          conversionFactor: factor,
          productUnitId: origItem.productUnitId || null,
          batchNumber: origItem.batchNumber || null,
          unitPrice: origItem.unitPrice,
          lineTotal,
        });
      }
      totalCOGS = roundTo(totalCOGS, 2);

      const revenueAcc = await findOrCreateSalesRevenueAccount(tx, companyId, createdBy);
      const cogsAcc = await findOrCreateCOGSAccount(tx, companyId, createdBy);
      const inventoryAcc = await findOrCreateInventoryAccount(tx, companyId, createdBy);
      const refundAcc = await resolveDebitAccountForPayment(tx, companyId, createdBy, refundMethod);

      const returnJeLines = [
        { accountId: revenueAcc.id, accountName: revenueAcc.name, accountCode: revenueAcc.code, debit: grandTotal, credit: 0 },
        { accountId: refundAcc.id, accountName: refundAcc.name, accountCode: refundAcc.code, debit: 0, credit: grandTotal },
        ...(!cutover ? [{ accountId: inventoryAcc.id, accountName: inventoryAcc.name, accountCode: inventoryAcc.code, debit: totalCOGS, credit: 0 },
        { accountId: cogsAcc.id, accountName: cogsAcc.name, accountCode: cogsAcc.code, debit: 0, credit: totalCOGS }] : []),
      ];
      const journalEntry = await tx.journalEntry.create({
        data: {
          entryNumber: generateJENumber(),
          date: new Date(),
          description: `POS Return ${returnNumber} from ${originalSale.invoiceNumber}`,
          reference: returnNumber,
          status: 'Posted', createdBy, postedBy: createdBy, postedAt: new Date(),
          companyId,
          lines: { create: returnJeLines },
        },
        include: { lines: true },
      });
      await BalanceCalculator.applyJournalLines(tx, journalEntry.lines || returnJeLines);

      const posReturn = await tx.pOSReturn.create({
        data: {
          id: `ret-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
          originalSaleId, returnNumber, shiftId,
          subtotal, discountTotal: 0, taxTotal: 0, grandTotal,
          refundedAmount: grandTotal, refundMethod, reason, approvedBy,
          companyId, createdBy,
          journalEntryId: journalEntry.id,
          items: { create: returnItemsData }
        },
        include: { items: true }
      });
      const allReturned = originalSale.items.every(origItem => {
        const returnedQty = [...priorItems,...returnItemsData].filter(ri => sameSaleUnit(origItem, ri)).reduce((s, ri) => s + ri.quantity, 0);
        return returnedQty >= origItem.quantity;
      });
      const update = allReturned ? {status:'Returned'} : {};
      if (originalSale.customerId) {
        const info = originalSale.deviceInfo ?? {};
        const rule = info.loyaltyRule ?? loyalty.defaultRule;
        const awarded = info.invoiceDetails?.earnedPoints ?? loyalty.earnedPoints(originalSale.grandTotal,rule);
        const refunded = priorReturns.reduce((n,r)=>n+r.refundedAmount,grandTotal);
        const remaining = allReturned ? 0 : loyalty.earnedPoints(Math.max(0,originalSale.grandTotal-refunded),rule);
        const revoked = Math.max(0,awarded-remaining);
        const delta = revoked - (info.loyaltyPointsReturned ?? 0);
        if (delta > 0) {
          await tx.customer.update({where:{id:originalSale.customerId,companyId},data:{loyaltyPoints:{decrement:delta}}});
          update.deviceInfo = {...info,loyaltyPointsReturned:revoked};
        }
      }
      if (Object.keys(update).length) {
        await tx.pOSSale.update({where:{id:originalSaleId},data:update});
      }

      await tx.pOSAuditLog.create({
        data: { action: 'Return', details: `POS Return ${returnNumber} — Refund: ${grandTotal}`, companyId, createdBy }
      });

      return { posReturn, journalEntry };
    };
    return existingTx ? run(existingTx) : prisma.$transaction(run, { isolationLevel: 'Serializable' });
  }
  static async voidSale({ saleId, companyId, createdBy, reason }, existingTx, reversalLines = null) {
    const run = async (tx) => {
      const cutover = await getFifoCutover(tx, companyId, { lock: true });
      const sale = await tx.pOSSale.findFirst({
        where: { id: saleId, companyId },
        include: { items: true, payments: true }
      });
      if (!sale) throw new Error('Sale not found');
      if (sale.status !== 'Completed') {
        throw new Error(`Only completed sales can be voided (current: ${sale.status})`);
      }
      if (sale.invoiceId) {
        throw new Error('Sale already converted to invoice — void the invoice instead');
      }

      let totalCOGS = 0;
      for (const item of sale.items) {
        if (!item.productId || (reversalLines && item.baseQuantity === 0)) continue;
        const product = await tx.product.findFirst({ where: { id: item.productId, companyId } });
        if (!product) continue;

        const locationId = await resolveSaleLocationId(tx, {
          companyId,
          terminalId: sale.terminalId,
          locationIdInput: null,
        });
        const factor = toNumber(item.conversionFactor, 1) > 0 ? toNumber(item.conversionFactor, 1) : 1;
        const baseQty = item.baseQuantity != null
          ? toNumber(item.baseQuantity)
          : roundTo(toNumber(item.quantity) * factor, 6);
        if (cutover) {
          await restoreFifoIssues(tx, {
            companyId, productId: product.id, originalReference: sale.invoiceNumber,
            originalReason: 'POS Sale', quantity: baseQty, productName: product.name,
            createdBy, reference: sale.invoiceNumber, reason: 'POS Void',
          });
          continue;
        }
        const adj = await adjustLocationStock(tx, {
          companyId,
          productId: product.id,
          locationId,
          delta: baseQty,
        });
        totalCOGS += toNumber(product.averageCost ?? product.costPrice) * baseQty;
        await tx.stockMovement.create({
          data: {
            productId: product.id,
            productName: product.name,
            type: 'stock_in',
            movementType: 'SALES_RETURN',
            quantity: item.quantity,
            baseQuantity: baseQty,
            uom: item.unitName || product.stockUnitName || 'Pcs',
            previousStock: adj.previousLocationStock,
            newStock: adj.newLocationStock,
            reason: 'POS Void',
            reference: sale.invoiceNumber,
            notes: `Void ${sale.invoiceNumber}: ${reason || ''}`,
            createdBy,
            companyId,
            locationId: locationId || null,
          }
        });
      }
      totalCOGS = roundTo(totalCOGS, 2);

      const revenueAcc = await findOrCreateSalesRevenueAccount(tx, companyId, createdBy);
      const cogsAcc = await findOrCreateCOGSAccount(tx, companyId, createdBy);
      const inventoryAcc = await findOrCreateInventoryAccount(tx, companyId, createdBy);

      const jeLines = [];
      for (const pmt of sale.payments) {
        const debitAcc = await resolveDebitAccountForPayment(tx, companyId, createdBy, pmt.paymentMethod);
        jeLines.push({
          accountId: debitAcc.id,
          accountName: debitAcc.name,
          accountCode: debitAcc.code,
          debit: 0,
          credit: pmt.amount
        });
      }
      jeLines.push({
        accountId: revenueAcc.id,
        accountName: revenueAcc.name,
        accountCode: revenueAcc.code,
        debit: sale.grandTotal,
        credit: 0
      });
      if (totalCOGS > 0) {
        jeLines.push({
          accountId: inventoryAcc.id,
          accountName: inventoryAcc.name,
          accountCode: inventoryAcc.code,
          debit: totalCOGS,
          credit: 0
        });
        jeLines.push({
          accountId: cogsAcc.id,
          accountName: cogsAcc.name,
          accountCode: cogsAcc.code,
          debit: 0,
          credit: totalCOGS
        });
      }

      if (reversalLines) {
        // Reverse the actual posted cost, even if product costs changed since checkout.
        jeLines.length = 0;
        for (const line of reversalLines) {
          jeLines.push({ accountId: line.accountId, accountName: line.accountName,
            accountCode: line.accountCode, debit: line.credit, credit: line.debit });
        }
      }
      const journalEntry = await tx.journalEntry.create({
        data: {
          entryNumber: generateJENumber(),
          date: new Date(),
          description: `POS Void ${sale.invoiceNumber} — ${reason || 'Voided'}`,
          reference: sale.invoiceNumber,
          status: 'Posted',
          createdBy,
          postedBy: createdBy,
          postedAt: new Date(),
          companyId,
          lines: { create: jeLines }
        },
        include: { lines: true },
      });
      await BalanceCalculator.applyJournalLines(tx, journalEntry.lines || jeLines);

      const updated = await tx.pOSSale.update({
        where: { id: saleId },
        data: {
          status: 'Cancelled',
          notes: `${sale.notes || ''}\nVOIDED: ${reason || ''}`.trim()
        },
        include: { items: true, payments: true }
      });

      if (sale.customerId) {
        const loyaltyRevoke = (sale.deviceInfo?.invoiceDetails?.earnedPoints ?? Math.floor(sale.grandTotal)) - (sale.deviceInfo?.loyaltyPointsReturned ?? 0);
        await tx.customer.update({
          where: { id: sale.customerId },
          data: {
            totalOrders: { decrement: 1 },
            totalSpent: { decrement: sale.grandTotal },
            loyaltyPoints: { decrement: loyaltyRevoke }
          }
        });
      }

      await tx.pOSAuditLog.create({
        data: {
          action: 'Void',
          details: `Voided POS sale ${sale.invoiceNumber} — ${reason || ''}`,
          companyId,
          createdBy
        }
      });

      return { sale: updated, journalEntry };
    };
    return existingTx ? run(existingTx) : prisma.$transaction(run);
  }

  static async deleteSale({ saleId, companyId, createdBy }) {
    return prisma.$transaction(async (tx) => {
      const key = { companyId, kind: 'sales', entityId: saleId };
      const existing = await tx.pOSBinEntry.findUnique({ where: { companyId_kind_entityId: key } });
      if (existing) return { id: saleId, invoiceNumber: existing.label };
      const sale = await tx.pOSSale.findFirst({
        where: { id: saleId, companyId },
        include: { items: { include: { product: true } }, returns: true, journalEntry: { include: { lines: true } } },
      });
      if (!sale) throw new Error('Sale not found');
      if (sale.invoiceId || sale.returns.length || sale.orderId || await tx.restaurantOrder.findFirst({ where: { companyId, posSaleId: saleId } })) {
        throw new Error('Resolve the linked invoice, return or restaurant order before moving this sale to Bin.');
      }
      if (sale.status === 'Completed') {
        const { normalizeItemType } = require('../services/recipeStockService');
        if (sale.items.some(item => item.batchNumber || item.product?.isBatchManaged ||
            item.product?.isExpiryManaged || normalizeItemType(item.product?.itemType) === 'MENU_ITEM')) {
          throw new Error('This sale uses batch or recipe stock and requires a stock-aware correction.');
        }
        await POSSaleModel.voidSale({ saleId, companyId, createdBy, reason: 'Moved to Bin' },
          tx, sale.journalEntry?.lines?.length ? sale.journalEntry.lines : null);
      }
      await tx.pOSSale.update({ where: { id: saleId }, data: { status: 'Binned', notes: sale.notes } });
      await tx.pOSBinEntry.create({
        data: { ...key, label: sale.invoiceNumber, state: { status: sale.status } },
      });
      return { id: saleId, invoiceNumber: sale.invoiceNumber, status: sale.status };
    }, { isolationLevel: 'Serializable', timeout: 30000 });
  }

  static async restoreBinnedSale(tx, entry, createdBy) {
    const sale = await tx.pOSSale.findFirst({
      where: { id: entry.entityId, companyId: entry.companyId, status: 'Binned' },
      include: { items: true, payments: true },
    });
    if (!sale) throw new Error('Sale not found');
    if (entry.state.status !== 'Completed') {
      return tx.pOSSale.update({ where: { id: sale.id }, data: { status: entry.state.status } });
    }
    const restored = await POSSaleModel.completeSale({
      ...sale,
      createdBy,
      items: sale.items.map(item => ({ ...item, discountPct: item.discount })),
      additionalCharges: sale.deviceInfo?.additionalCharges,
      invoiceDetails: sale.deviceInfo?.invoiceDetails,
      allowMissingSalesAgent: true,
    }, tx, sale);
    const fields = ['subtotal', 'grandTotal', 'taxTotal', 'changeAmount', 'paidAmount'];
    const lineKey = item => JSON.stringify([
      item.productId, item.productName, item.quantity, item.baseQuantity,
      item.unitPrice, item.discount, item.taxRate, item.taxAmount, item.lineTotal,
    ]);
    const oldLines = sale.items.map(lineKey).sort();
    const newLines = restored.sale.items.map(lineKey).sort();
    if (fields.some(field => Math.abs(restored.sale[field] - sale[field]) > 0.001) ||
        JSON.stringify(oldLines) !== JSON.stringify(newLines)) {
      throw new Error('Current item or tax settings would change the original invoice.');
    }
    return tx.pOSSale.update({ where: { id: sale.id }, data: {
      fiscalYearId: sale.fiscalYearId, deviceInfo: sale.deviceInfo ?? undefined,
      salesPersonId: sale.salesPersonId, salesPerson: sale.salesPerson,
      commissionPercent: sale.commissionPercent, commissionAmount: sale.commissionAmount,
    } });
  }

  static async batchSync(transactions, companyId, createdBy) {
    async function resolveOpenShiftId(shiftId) {
      if (shiftId && !String(shiftId).startsWith('local-shift-')) {
        const known = await prisma.pOSShift.findFirst({
          where: { id: String(shiftId), companyId },
          select: { id: true },
        });
        if (known) return known.id;
      }
      const active = await prisma.pOSShift.findFirst({
        where: { cashierId: createdBy, companyId, status: 'Open' },
        select: { id: true },
      });
      if (active) return active.id;
      const terminal = await prisma.pOSTerminal.findFirst({
        where: { companyId, isDeleted: false, isActive: true },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (!terminal) {
        throw new Error('No POS terminal configured. Create a terminal before syncing returns.');
      }
      const created = await prisma.pOSShift.create({
        data: {
          cashierId: createdBy,
          companyId,
          terminalId: terminal.id,
          status: 'Open',
          openingCash: 0,
          openedAt: new Date(),
        },
      });
      return created.id;
    }

    const results = [];
    for (const tx of transactions) {
      try {
        if (String(tx.type || '').toUpperCase() === 'RETURN') {
          let originalSaleId = tx.originalSaleId || tx.saleId;
          if (!originalSaleId && tx.invoiceNumber) {
            const byInvoice = await prisma.pOSSale.findFirst({
              where: { invoiceNumber: String(tx.invoiceNumber).trim(), companyId },
              select: { id: true },
            });
            if (byInvoice) originalSaleId = byInvoice.id;
          } else if (originalSaleId) {
            const known = await prisma.pOSSale.findFirst({
              where: { id: String(originalSaleId), companyId },
              select: { id: true },
            });
            if (!known && tx.invoiceNumber) {
              const byInvoice = await prisma.pOSSale.findFirst({
                where: { invoiceNumber: String(tx.invoiceNumber).trim(), companyId },
                select: { id: true },
              });
              if (byInvoice) originalSaleId = byInvoice.id;
            }
          }
          if (!originalSaleId) throw new Error('Return is missing originalSaleId/saleId');
          const returnItems = (tx.returnItems || tx.items || []).map((ri) => ({
            productId: ri.productId,
            unitName: ri.unitName,
            quantity: ri.quantity,
          }));
          if (returnItems.length === 0) throw new Error('Return has no items to refund');

          const existingReturn = await POSSaleModel.findExistingReturnForItems(
            originalSaleId,
            companyId,
            returnItems
          );
          if (existingReturn) {
            results.push({
              id: tx.id,
              returnNumber: existingReturn.returnNumber,
              status: 'skipped',
              reason: 'Return already synced',
            });
            continue;
          }

          const shiftId = await resolveOpenShiftId(tx.shiftId);
          const result = await POSSaleModel.processReturn({
            originalSaleId,
            returnItems,
            refundMethod: tx.refundMethod || 'Cash',
            reason: tx.reason || 'Returned at POS (offline sync)',
            approvedBy: createdBy,
            companyId,
            createdBy,
            shiftId,
          });
          results.push({
            id: tx.id,
            returnNumber: result.posReturn.returnNumber,
            status: 'success',
          });
          continue;
        }
        const removed = tx.id && await prisma.pOSBinEntry.findUnique({
          where: { companyId_kind_entityId: { companyId, kind: 'sales', entityId: tx.id } },
          select: { entityId: true },
        });
        if (removed) {
          results.push({ id: tx.id, status: 'skipped', reason: 'Sale moved to Bin' });
          continue;
        }
        const existing = tx.id && await prisma.pOSSale.findFirst({ where: { id: tx.id, companyId } });
        if (existing) {
          results.push({ id: tx.id, status: 'skipped', reason: 'Already synced' });
          continue;
        }
        let shiftId = tx.shiftId;
        let terminalId = tx.terminalId;
        if (!terminalId || terminalId === 'default-terminal' || String(terminalId).startsWith('local-term-')) {
          const existingTerminal = await prisma.pOSTerminal.findFirst({
            where: { companyId, isDeleted: false, isActive: true },
            orderBy: { createdAt: 'asc' },
          });
          if (existingTerminal) {
            terminalId = existingTerminal.id;
          } else {
            const createdTerminal = await prisma.pOSTerminal.create({
              data: {
                name: 'Mobile POS',
                code: `MOB-${Date.now().toString().slice(-6)}`,
                companyId,
                createdBy,
                status: 'Active',
                isActive: true,
              },
            });
            terminalId = createdTerminal.id;
          }
        }

        // Drop unknown / local-only shift ids so we can attach to an open cloud shift
        if (shiftId && !String(shiftId).startsWith('local-shift-')) {
          const knownShift = await prisma.pOSShift.findFirst({
            where: { id: shiftId, companyId },
            select: { id: true },
          });
          if (!knownShift) shiftId = null;
        }

        if (!shiftId || String(shiftId).startsWith('local-shift-')) {
          // If no valid shift ID or local shift ID, get/create active shift
          const activeShift = await prisma.pOSShift.findFirst({
            where: { cashierId: createdBy, companyId, status: 'Open' }
          });
          if (activeShift) {
            shiftId = activeShift.id;
            if (activeShift.terminalId) {
              terminalId = activeShift.terminalId;
            }
          } else {
            const newShift = await prisma.pOSShift.create({
              data: {
                cashierId: createdBy,
                companyId,
                terminalId: terminalId,
                status: 'Open',
                openingCash: 0,
                openedAt: new Date(),
              }
            });
            shiftId = newShift.id;
          }
        }

        const result = await POSSaleModel.completeSale({
          ...tx,
          shiftId,
          terminalId,
          companyId,
          createdBy,
          isOffline: true,
          skipStockChecks: true,
          // Offline POS may not have captured a salesperson; don't block the whole sync queue
          allowMissingSalesAgent: true,
        });
        results.push({ id: tx.id, invoiceNumber: result.sale.invoiceNumber, updatedAt: result.sale.updatedAt, status: 'success' });
      } catch (err) {
        results.push({ id: tx.id || tx.saleId, status: 'failed', reason: err.message });
      }
    }
    return results;
  }

  static async findExistingReturnForItems(originalSaleId, companyId, returnItems) {
    const returns = await prisma.pOSReturn.findMany({
      where: { originalSaleId, companyId },
      include: { items: true },
    });
    if (!returns.length) return null;
    const includeUnits = returnItems.some(item => item.unitName);
    const target = returnSignature(returnItems, includeUnits);
    return returns.find(r => returnSignature(r.items, includeUnits) === target) || null;
  }
  static async findByInvoice(invoiceNumber, companyId) {
    return prisma.pOSSale.findFirst({
      where: { invoiceNumber: String(invoiceNumber).trim(), companyId, status: { not: 'Binned' } },
      include: {
        items: { include: { product: { select: { id: true, name: true, sku: true, sellingPrice: true, mainImage: true } } } },
        payments: true,
        shift: { include: { cashier: { select: { id: true, firstName: true, lastName: true } }, terminal: true } },
        terminal: true,
        customer: true,
        returns: { include: { items: true } },
      },
    });
  }

  static async findById(id, companyId) {
    return prisma.pOSSale.findFirst({
      where: { id, companyId, status: { not: 'Binned' } },
      include: {
        items: { include: { product: { select: { id: true, name: true, sku: true, sellingPrice: true, mainImage: true } } } },
        payments: true,
        shift: { include: { cashier: { select: { id: true, firstName: true, lastName: true } }, terminal: true } },
        terminal: true,
        customer: true,
        journalEntry: { include: { lines: { include: { account: true } } } },
        returns: { include: { items: true } }
      }
    });
  }

  
  static async findAll(filter = {}, options = {}) {
    const { skip, take, orderBy = { createdAt: 'desc' } } = options;
    return prisma.pOSSale.findMany({
      where: filter,
      skip, take, orderBy,
      include: {
        items: true, payments: true,
        customer: { select: { id: true, name: true, phone: true } },
        shift: {
          include: {
            cashier: { select: { id: true, firstName: true, lastName: true } },
            terminal: {
              select: {
                id: true,
                name: true,
                code: true,
                locationId: true,
                location: { select: { id: true, name: true, code: true, type: true } },
              },
            },
          },
        },
      }
    });
  }

  static async count(filter = {}) {
    return prisma.pOSSale.count({ where: filter });
  }
}

module.exports = POSSaleModel;
