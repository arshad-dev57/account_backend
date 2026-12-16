// warehouse/controller/purchaseInvoiceController.js - COMPLETE CORRECTED

const PurchaseInvoice = require('../models/PurchaseInvoice');
const prisma = require('../../prisma/client');
const taxCalculationService = require('../../tax/services/taxCalculationService');
const { fiscalYearGuard } = require('../../middleware/fiscalYearMiddleware');
const { resolveFiscalYearId } = require('../../utils/fiscalYearHelper');
const {
  normalizeInstallmentPurchaseInput,
  createPurchaseInstallmentSchedule,
} = require('../../services/installmentScheduleService');
const {
  resolveEffectiveCompanyConfig,
  assertInstallmentPurchaseAllowed,
} = require('../../utils/companyBusinessConfig');

/** Professional header details + extra charges accepted on every create route. */
const INVOICE_EXTRA_KEYS = [
  'supplierAddress',
  'supplierTaxNumber',
  'supplierInvoiceDate',
  'referenceNo',
  'billingAddress',
  'deliveryAddress',
  'shippingMethod',
  'deliveryTerms',
  'shippingCharges',
  'otherCharges',
  'roundOff',
  'termsConditions',
  'internalNotes',
  'currencyId',
  'exchangeRate',
  'exchangeRateDate',
  'locationId',
  'items',
];

function pickInvoiceExtras(body = {}) {
  const out = {};
  for (const key of INVOICE_EXTRA_KEYS) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  // Draft = saved & editable, not yet posted (no journal / payable / stock)
  const saveAsDraft = body.saveAsDraft === true || body.saveAsDraft === 'true';
  if (saveAsDraft) {
    if (body.isInstallmentPurchase === true || body.isInstallmentPurchase === 'true') {
      const err = new Error(
        'Installment purchase invoices must be posted directly; they cannot be saved as a draft'
      );
      err.statusCode = 400;
      throw err;
    }
    out.saveAsDraft = true;
  }
  return out;
}

async function attachPurchaseInstallmentSchedule(companyId, invoice, body, postingDate) {
  if (invoice?.invoiceStatus === 'Draft') return invoice;
  const installmentInput = normalizeInstallmentPurchaseInput(body || {});
  if (!installmentInput.isInstallmentPurchase || !invoice?.id) return invoice;

  const businessConfig = await resolveEffectiveCompanyConfig(companyId);
  assertInstallmentPurchaseAllowed(businessConfig, { isInstallment: true });

  const plan = await createPurchaseInstallmentSchedule({
    companyId,
    invoiceId: invoice.id,
    grandTotal: invoice.grandTotal,
    invoiceDate: invoice.invoiceDate || postingDate || new Date(),
    planInput: installmentInput,
  });

  return prisma.purchaseInvoice.update({
    where: { id: invoice.id },
    data: {
      isInstallmentPurchase: true,
      downPaymentAmount: plan.downPaymentAmount,
      installmentCount: plan.installmentCount,
      installmentFrequency: plan.installmentFrequency,
      installmentAmount: plan.installmentAmount,
    },
    include: {
      installmentSchedules: { orderBy: { installmentNumber: 'asc' } },
      items: true,
      supplier: true,
    },
  });
}

// ============================================================
// ─── PURCHASE INVOICE CONTROLLERS ──────────────────────────────
// ============================================================

// @desc    Create Purchase Invoice from Goods Receiving
// @route   POST /api/purchase/invoices/from-grn
// @access  Private
const createInvoiceFromGRN = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const {
      goodsReceivingId,
      supplierInvoiceNo,
      invoiceDate,
      dueDate,
      paymentTerms,
      notes
    } = req.body;

    const postingDate = invoiceDate ? new Date(invoiceDate) : new Date();

    try {
      await fiscalYearGuard(userId, postingDate);
    } catch (err) {
      if (err.code === 'FISCAL_YEAR_CLOSED') {
        return res.status(400).json({ success: false, message: err.message });
      }
      throw err;
    }

    const fiscalYearId = await resolveFiscalYearId(userId, postingDate);

    if (!goodsReceivingId) {
      return res.status(400).json({
        success: false,
        message: 'Goods receiving ID is required'
      });
    }

    const grn = await prisma.goodsReceiving.findFirst({
      where: {
        id: goodsReceivingId,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      }
    });

    if (!grn) {
      return res.status(404).json({
        success: false,
        message: 'Goods receiving not found'
      });
    }

    if (grn.status === 'Draft') {
      return res.status(400).json({
        success: false,
        message: 'Cannot create invoice from draft GRN. Please confirm GRN first.'
      });
    }

    const existingInvoice = await prisma.purchaseInvoice.findFirst({
      where: {
        goodsReceivingId: goodsReceivingId,
        isActive: true,
        isDeleted: false,
        invoiceStatus: { notIn: ['Cancelled'] }
      }
    });

    if (existingInvoice) {
      const [prepared] = await PurchaseInvoice.prepareGrnsForInvoicing([grn], companyId);
      if (!prepared || !prepared.items || prepared.items.length === 0 || prepared.totalQuantity <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Invoice already exists and GRN is fully invoiced'
        });
      }
    }

    const invoiceData = {
      ...pickInvoiceExtras(req.body),
      goodsReceivingId,
      supplierInvoiceNo,
      invoiceDate,
      dueDate,
      paymentTerms,
      notes,
      createdBy: userId,
      userId: userId,
      companyId: companyId,
      fiscalYearId
    };

    let invoice = await PurchaseInvoice.createFromGRN(invoiceData);
    invoice = await attachPurchaseInstallmentSchedule(
      companyId,
      invoice,
      req.body,
      postingDate
    );

    if (invoice.invoiceStatus !== 'Draft') await taxCalculationService.recordFromDocument({
      companyId,
      transactionId: invoice.id,
      transactionType: 'PurchaseInvoice',
      items: invoice.items || []
    });

    res.status(201).json({
      success: true,
      message: invoice.invoiceStatus === 'Draft' ? 'Purchase invoice saved as draft' : 'Purchase invoice created and posted successfully',
      data: invoice
    });
  } catch (error) {
    console.error('Create invoice from GRN error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Create Purchase Invoice from multiple GRNs/POs
// @route   POST /api/purchase/invoices/from-sources
// @access  Private
const createInvoiceFromSources = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const {
      goodsReceivingIds,
      purchaseOrderIds,
      items,
      supplierInvoiceNo,
      invoiceDate,
      dueDate,
      paymentTerms,
      notes,
      locationId,
    } = req.body;

    const postingDate = invoiceDate ? new Date(invoiceDate) : new Date();
    try {
      await fiscalYearGuard(userId, postingDate);
    } catch (err) {
      if (err.code === 'FISCAL_YEAR_CLOSED') {
        return res.status(400).json({ success: false, message: err.message });
      }
      throw err;
    }

    const fiscalYearId = await resolveFiscalYearId(userId, postingDate);

    let invoice = await PurchaseInvoice.createFromSources({
      ...pickInvoiceExtras(req.body),
      goodsReceivingIds: goodsReceivingIds || [],
      purchaseOrderIds: purchaseOrderIds || [],
      items,
      supplierInvoiceNo,
      invoiceDate,
      dueDate,
      paymentTerms,
      notes,
      locationId,
      createdBy: userId,
      userId,
      companyId,
      fiscalYearId,
    });

    invoice = await attachPurchaseInstallmentSchedule(
      companyId,
      invoice,
      req.body,
      postingDate
    );

    res.status(201).json({
      success: true,
      message: invoice.invoiceStatus === 'Draft' ? 'Purchase invoice saved as draft' : 'Purchase invoice created and posted successfully',
      data: invoice,
    });
  } catch (error) {
    console.error('Create invoice from sources error:', error);
    res.status(error.statusCode || 400).json({
      success: false,
      code: error.code,
      message: error.message || 'Server error',
    });
  }
};

// @desc    Create manual Purchase Invoice (supplier + items picked directly)
// @route   POST /api/purchase/invoices/manual
// @access  Private
const createManualInvoice = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = req.user.companyId;
    const {
      supplierId,
      items,
      supplierInvoiceNo,
      invoiceDate,
      dueDate,
      paymentTerms,
      notes,
    } = req.body;

    if (!supplierId) {
      return res.status(400).json({ success: false, message: 'Supplier is required' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Add at least one item to the invoice',
      });
    }

    const postingDate = invoiceDate ? new Date(invoiceDate) : new Date();
    try {
      await fiscalYearGuard(userId, postingDate);
    } catch (err) {
      if (err.code === 'FISCAL_YEAR_CLOSED') {
        return res.status(400).json({ success: false, message: err.message });
      }
      throw err;
    }

    const fiscalYearId = await resolveFiscalYearId(userId, postingDate);

    let invoice = await PurchaseInvoice.createManual({
      ...pickInvoiceExtras(req.body),
      supplierId,
      items,
      supplierInvoiceNo,
      invoiceDate,
      dueDate,
      paymentTerms,
      notes,
      createdBy: userId,
      userId,
      companyId,
      fiscalYearId,
    });

    invoice = await attachPurchaseInstallmentSchedule(
      companyId,
      invoice,
      req.body,
      postingDate
    );

    if (invoice.invoiceStatus !== 'Draft') await taxCalculationService.recordFromDocument({
      companyId,
      transactionId: invoice.id,
      transactionType: 'PurchaseInvoice',
      items: invoice.items || [],
    });

    res.status(201).json({
      success: true,
      message: invoice.invoiceStatus === 'Draft' ? 'Purchase invoice saved as draft' : 'Manual purchase invoice created and posted successfully',
      data: invoice,
    });
  } catch (error) {
    console.error('Create manual purchase invoice error:', error);
    res.status(error.statusCode || 400).json({
      success: false,
      code: error.code,
      message: error.message || 'Server error',
    });
  }
};

// @desc    Create Purchase Invoice from Purchase Order
// @route   POST /api/purchase/invoices/from-po
// @access  Private
const createInvoiceFromPurchaseOrder = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const {
      purchaseOrderId,
      supplierInvoiceNo,
      invoiceDate,
      dueDate,
      paymentTerms,
      notes
    } = req.body;

    if (!purchaseOrderId) {
      return res.status(400).json({
        success: false,
        message: 'Purchase order ID is required'
      });
    }

    const purchaseOrder = await prisma.purchaseOrder.findFirst({
      where: {
        id: purchaseOrderId,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      }
    });

    if (!purchaseOrder) {
      return res.status(404).json({
        success: false,
        message: 'Purchase order not found'
      });
    }

    const existingInvoice = await prisma.purchaseInvoice.findFirst({
      where: {
        purchaseOrderId: purchaseOrderId,
        isActive: true,
        isDeleted: false
      }
    });

    if (existingInvoice) {
      return res.status(400).json({
        success: false,
        message: 'Invoice already exists for this purchase order'
      });
    }

    const invoiceData = {
      ...pickInvoiceExtras(req.body),
      purchaseOrderId,
      supplierInvoiceNo,
      invoiceDate,
      dueDate,
      paymentTerms,
      notes,
      createdBy: userId,
      userId: userId,
      companyId: companyId,
      fiscalYearId: null
    };

    let invoice = await PurchaseInvoice.createFromPurchaseOrder(invoiceData);
    invoice = await attachPurchaseInstallmentSchedule(
      companyId,
      invoice,
      req.body,
      invoiceDate ? new Date(invoiceDate) : new Date()
    );

    if (invoice.invoiceStatus !== 'Draft') await taxCalculationService.recordFromDocument({
      companyId,
      transactionId: invoice.id,
      transactionType: 'PurchaseInvoice',
      items: invoice.items || []
    });

    res.status(201).json({
      success: true,
      message: invoice.invoiceStatus === 'Draft' ? 'Purchase invoice saved as draft' : 'Purchase invoice created and posted successfully',
      data: invoice
    });
  } catch (error) {
    console.error('Create invoice from PO error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Post Purchase Invoice (Create Accounting Entries)
// @route   POST /api/purchase/invoices/:id/post
// @access  Private
const postPurchaseInvoice = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;

    const invoice = await prisma.purchaseInvoice.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      }
    });

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: 'Invoice not found'
      });
    }

    if (invoice.invoiceStatus === 'Posted') {
      return res.status(400).json({
        success: false,
        message: 'Invoice already posted'
      });
    }

    if (invoice.invoiceStatus === 'Cancelled') {
      return res.status(400).json({
        success: false,
        message: 'Cannot post cancelled invoice'
      });
    }

    try {
      await fiscalYearGuard(userId, invoice.invoiceDate ? new Date(invoice.invoiceDate) : new Date());
    } catch (err) {
      if (err.code === 'FISCAL_YEAR_CLOSED') {
        return res.status(400).json({ success: false, message: err.message });
      }
      throw err;
    }

    const postedInvoice = await PurchaseInvoice.postInvoice(id, userId);

    await taxCalculationService.recordFromDocument({
      companyId,
      transactionId: postedInvoice.id,
      transactionType: 'PurchaseInvoice',
      items: postedInvoice.items || [],
    });

    res.status(200).json({
      success: true,
      message: 'Purchase invoice posted successfully',
      data: postedInvoice
    });
  } catch (error) {
    console.error('Post purchase invoice error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get All Purchase Invoices with Filters
// @route   GET /api/purchase/invoices
// @access  Private
const getPurchaseInvoices = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const {
      page = 1,
      limit = 20,
      search,
      status,
      paymentStatus,
      supplierId,
      purchaseOrderId,
      goodsReceivingId,
      fromDate,
      toDate,
      sortBy = 'createdAt',
      sortOrder = 'desc'
    } = req.query;

    // ✅ FIXED: Use createdBy and companyId
    const filter = {
      createdBy: userId,      // ✅ Use createdBy instead of userId
      companyId: companyId,   // ✅ Use companyId
      isActive: true,
      isDeleted: false
    };

    if (search) {
      filter.OR = [
        { invoiceNumber: { contains: search, mode: 'insensitive' } },
        { supplierName: { contains: search, mode: 'insensitive' } },
        { supplierInvoiceNo: { contains: search, mode: 'insensitive' } },
        { purchaseOrderNumber: { contains: search, mode: 'insensitive' } }
      ];
    }

    if (status && status !== 'all') {
      filter.invoiceStatus = status;
    }

    if (paymentStatus && paymentStatus !== 'all') {
      filter.paymentStatus = paymentStatus;
    }

    if (supplierId) {
      filter.supplierId = supplierId;
    }

    if (purchaseOrderId) {
      filter.purchaseOrderId = purchaseOrderId;
    }

    if (goodsReceivingId) {
      filter.goodsReceivingId = goodsReceivingId;
    }

    if (fromDate || toDate) {
      filter.invoiceDate = {};
      if (fromDate) filter.invoiceDate.gte = new Date(fromDate);
      if (toDate) {
        const endDate = new Date(toDate);
        endDate.setHours(23, 59, 59, 999);
        filter.invoiceDate.lte = endDate;
      }
    }

    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;
    const dir = sortOrder === 'asc' ? 'asc' : 'desc';
    const allowedSort = new Set([
      'createdAt',
      'invoiceDate',
      'invoiceNumber',
      'supplierName',
      'invoiceStatus',
      'paymentStatus',
      'grandTotal',
    ]);
    const sortField = allowedSort.has(String(sortBy)) ? String(sortBy) : 'createdAt';
    const orderBy =
      sortField === 'createdAt'
        ? { createdAt: dir }
        : [{ [sortField]: dir }, { createdAt: 'desc' }];

    // ✅ FIXED: Pass companyId to getStats
    const [invoices, total, stats] = await Promise.all([
      PurchaseInvoice.findAll(filter, { skip, take: limitNum, orderBy }),
      PurchaseInvoice.count(filter),
      PurchaseInvoice.getStats(companyId)  // ✅ Pass companyId
    ]);

    res.status(200).json({
      success: true,
      count: invoices.length,
      data: invoices,
      stats,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum),
        hasNext: pageNum < Math.ceil(total / limitNum),
        hasPrev: pageNum > 1
      }
    });
  } catch (error) {
    console.error('Get purchase invoices error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Purchase Invoice by ID
// @route   GET /api/purchase/invoices/:id
// @access  Private
const getPurchaseInvoiceById = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;

    const invoice = await prisma.purchaseInvoice.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      },
      include: {
        items: {
          include: {
            product: {
              select: { id: true, name: true, sku: true, costPrice: true, hsCode: true, stockUnitName: true }
            }
          }
        },
        supplier: true,
        purchaseOrder: {
          include: {
            supplier: true
          }
        },
        goodsReceiving: {
          include: {
            items: true
          }
        },
        creator: {
          select: { id: true, firstName: true, lastName: true, email: true }
        },
        updater: {
          select: { id: true, firstName: true, lastName: true, email: true }
        },
        journalEntry: {
          include: {
            lines: {
              include: {
                account: true
              }
            }
          }
        },
        accountsPayable: {
          include: {
            payments: true
          }
        },
        inventoryAccount: true,
        apAccount: true,
        sources: {
          include: {
            purchaseOrder: { select: { id: true, orderNumber: true } },
            goodsReceiving: {
              select: {
                id: true,
                grnNumber: true,
                purchaseOrderNumber: true,
                purchaseOrderNumbers: true,
              },
            },
          },
        },
        currency: true,
        baseCurrency: true,
        location: { select: { id: true, name: true, code: true, address: true } },
        installmentSchedules: {
          orderBy: { installmentNumber: 'asc' },
        },
      }
    });

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: 'Invoice not found'
      });
    }

    const isDraft = invoice.invoiceStatus === 'Draft';

    // Header totals are stored on the invoice (items + shipping / other charges /
    // round-off), and Draft edits recalculate them in PurchaseInvoice.update().
    // Do not re-derive them from the lines here or the extra charges get lost.
    res.status(200).json({
      success: true,
      data: {
        ...invoice,
        canEdit: isDraft,
        canPost: isDraft,
        canCancel: ['Posted', 'Partially Paid'].includes(invoice.invoiceStatus),
        canDelete: isDraft,
        totalItems: invoice.items?.length || 0,
      }
    });
  } catch (error) {
    console.error('Get purchase invoice error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Purchase Invoice by Number
// @route   GET /api/purchase/invoices/number/:invoiceNumber
// @access  Private
const getPurchaseInvoiceByNumber = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { invoiceNumber } = req.params;

    const invoice = await prisma.purchaseInvoice.findFirst({
      where: {
        invoiceNumber: invoiceNumber,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      },
      include: {
        items: {
          include: {
            product: {
              select: { id: true, name: true, sku: true }
            }
          }
        },
        supplier: true,
        journalEntry: {
          include: {
            lines: {
              include: {
                account: true
              }
            }
          }
        },
        accountsPayable: {
          include: {
            payments: true
          }
        }
      }
    });

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: 'Invoice not found'
      });
    }

    res.status(200).json({
      success: true,
      data: invoice
    });
  } catch (error) {
    console.error('Get purchase invoice by number error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Update Purchase Invoice (Draft only)
// @route   PUT /api/purchase/invoices/:id
// @access  Private
const updatePurchaseInvoice = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;
    const {
      supplierInvoiceNo,
      invoiceDate,
      dueDate,
      paymentTerms,
      items,
      notes,
      status
    } = req.body;

    const invoice = await prisma.purchaseInvoice.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      }
    });

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: 'Invoice not found'
      });
    }

    if (invoice.invoiceStatus === 'Posted') {
      return res.status(400).json({
        success: false,
        message: 'Cannot update posted invoice'
      });
    }

    if (invoice.invoiceStatus === 'Cancelled') {
      return res.status(400).json({
        success: false,
        message: 'Cannot update cancelled invoice'
      });
    }

    const updateData = {
      ...pickInvoiceExtras(req.body),
      updatedBy: userId,
      ...(supplierInvoiceNo !== undefined && { supplierInvoiceNo }),
      ...(invoiceDate && { invoiceDate: new Date(invoiceDate) }),
      ...(dueDate && { dueDate: new Date(dueDate) }),
      ...(paymentTerms && { paymentTerms }),
      ...(notes !== undefined && { notes }),
      ...(status && { invoiceStatus: status })
    };

    if (items) {
      const processedItems = [];
      for (const item of items) {
        const product = await prisma.product.findFirst({
          where: {
            id: item.productId,
            companyId: companyId,
            isActive: true
          }
        });

        if (!product) {
          return res.status(404).json({
            success: false,
            message: `Product not found: ${item.productName || item.productId}`
          });
        }

        processedItems.push({
          productId: product.id,
          productName: product.name,
          sku: product.sku,
          quantity: item.quantity,
          unitPrice: item.unitPrice ?? product.costPrice ?? 0,
          discount: item.discount || 0,
          taxRate: item.taxRate ?? product.taxRate ?? 0,
          notes: item.notes || '',
          ...(item.purchaseOrderItemId && { purchaseOrderItemId: item.purchaseOrderItemId })
        });
      }
      updateData.items = processedItems;
    }

    const updatedInvoice = await PurchaseInvoice.update(id, updateData);

    res.status(200).json({
      success: true,
      message: 'Purchase invoice updated successfully',
      data: updatedInvoice
    });
  } catch (error) {
    console.error('Update purchase invoice error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Cancel Purchase Invoice
// @route   POST /api/purchase/invoices/:id/cancel
// @access  Private
const cancelPurchaseInvoice = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;
    const { reason } = req.body;

    const invoice = await prisma.purchaseInvoice.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      }
    });

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: 'Invoice not found'
      });
    }

    if (invoice.invoiceStatus === 'Cancelled') {
      return res.status(400).json({
        success: false,
        message: 'Invoice already cancelled'
      });
    }

    if (invoice.invoiceStatus === 'Posted' && invoice.paidAmount > 0) {
      return res.status(400).json({
        success: false,
        message: 'Cannot cancel invoice with payments'
      });
    }

    const cancelledInvoice = await PurchaseInvoice.cancelInvoice(id, userId, reason);

    res.status(200).json({
      success: true,
      message: 'Purchase invoice cancelled successfully',
      data: cancelledInvoice
    });
  } catch (error) {
    console.error('Cancel purchase invoice error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Delete Purchase Invoice (Soft Delete)
// @route   DELETE /api/purchase/invoices/:id
// @access  Private
const deletePurchaseInvoice = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;

    const invoice = await prisma.purchaseInvoice.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      }
    });

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: 'Invoice not found'
      });
    }

    if (invoice.invoiceStatus === 'Posted') {
      return res.status(400).json({
        success: false,
        message: 'Cannot delete posted invoice'
      });
    }

    await PurchaseInvoice.softDelete(id, userId);

    res.status(200).json({
      success: true,
      message: 'Purchase invoice deleted successfully'
    });
  } catch (error) {
    console.error('Delete purchase invoice error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Purchase Invoice Stats
// @route   GET /api/purchase/invoices/stats
// @access  Private
const getPurchaseInvoiceStats = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    // ✅ FIXED: Pass companyId
    const stats = await PurchaseInvoice.getStats(companyId);

    res.status(200).json({
      success: true,
      data: stats
    });
  } catch (error) {
    console.error('Get purchase invoice stats error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Supplier Purchase Invoice Summary
// @route   GET /api/purchase/invoices/supplier/:supplierId/summary
// @access  Private
const getSupplierPurchaseInvoiceSummary = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { supplierId } = req.params;

    // ✅ FIXED: Pass companyId first
    const summary = await PurchaseInvoice.getSupplierSummary(companyId, supplierId);

    res.status(200).json({
      success: true,
      data: summary
    });
  } catch (error) {
    console.error('Get supplier purchase invoice summary error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Available Goods Receivings for Invoicing
// @route   GET /api/purchase/invoices/available-grns
// @access  Private
const getAvailableGRNsForInvoicing = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { search, page = 1, limit = 20 } = req.query;

    const where = {
      companyId: companyId,
      isActive: true,
      isDeleted: false,
      status: {
        in: ['Partially Received', 'Fully Received']
      }
    };

    if (search && search.trim().length >= 2) {
      where.OR = [
        { grnNumber: { contains: search, mode: 'insensitive' } },
        { supplierName: { contains: search, mode: 'insensitive' } },
        { purchaseOrderNumber: { contains: search, mode: 'insensitive' } },
        { supplier: { phone: { contains: search, mode: 'insensitive' } } },
        { supplier: { email: { contains: search, mode: 'insensitive' } } }
      ];
    }

    const grns = await prisma.goodsReceiving.findMany({
      where,
      include: {
        items: {
          include: {
            product: true,
            purchaseOrderItem: true
          }
        },
        supplier: true,
        purchaseOrder: true,
        location: {
          select: { id: true, name: true, code: true, type: true }
        },
        purchaseOrders: true,
        purchaseInvoices: {
          where: {
            isActive: true,
            isDeleted: false,
            invoiceStatus: { notIn: ['Cancelled'] }
          },
          select: {
            id: true,
            invoiceNumber: true,
            invoiceStatus: true
          }
        }
      },
      take: 500,
      orderBy: {
        receivingDate: 'desc'
      }
    });

    const grnsWithStatus = (
      await PurchaseInvoice.consolidateGrnsForInvoicing(grns, companyId)
    ).map((prepared) => {
      const grn = prepared.grn;
      const items = prepared.items;
      const itemPreview = items
        .slice(0, 3)
        .map((item) => item.productName)
        .filter(Boolean)
        .join(', ');

      return {
        id: grn.id,
        goodsReceivingIds: prepared.linkedGrnIds,
        grnNumber:
          prepared.grnCount > 1 ? prepared.grnNumbers : grn.grnNumber,
        grnNumbers: prepared.grnNumbers,
        grnCount: prepared.grnCount,
        isConsolidated: prepared.grnCount > 1,
        purchaseOrderId: grn.purchaseOrderId,
        purchaseOrderNumber:
          grn.purchaseOrderNumber || grn.purchaseOrder?.orderNumber,
        purchaseOrderNumbers:
          grn.purchaseOrderNumbers ||
          (grn.purchaseOrders?.length
            ? grn.purchaseOrders.map((l) => l.purchaseOrderNumber).join(', ')
            : grn.purchaseOrderNumber || grn.purchaseOrder?.orderNumber),
        supplierId: grn.supplierId,
        supplierName: grn.supplierName,
        supplierEmail: grn.supplier?.email || grn.purchaseOrder?.supplierEmail,
        supplierPhone: grn.supplier?.phone || grn.purchaseOrder?.supplierPhone,
        supplierAddress: grn.supplier?.address || grn.purchaseOrder?.supplierAddress,
        supplierCompanyName: grn.supplier?.companyName || null,
        supplierContactPerson: grn.supplier?.contactPerson || null,
        supplierPaymentTerms: grn.supplier?.paymentTerms || null,
        supplierGstNumber: grn.supplier?.gstNumber || grn.supplier?.taxId || null,
        receivingDate: grn.receivingDate,
        receivedBy: grn.receivedBy,
        notes: grn.notes,
        status: grn.status,
        locationId: grn.locationId,
        locationName: grn.location?.name,
        locationCode: grn.location?.code,
        hasInvoice: (prepared.purchaseInvoices || []).length > 0,
        invoiceCount: (prepared.purchaseInvoices || []).length,
        invoices: prepared.purchaseInvoices || [],
        hasReceivedItems: items.length > 0,
        totalQuantity: prepared.totalQuantity,
        invoiceSubtotal: prepared.invoiceSubtotal,
        totalDiscount: prepared.totalDiscount,
        totalTax: prepared.totalTax,
        grandTotal: prepared.grandTotal,
        itemCount: items.length,
        itemPreview,
        items
      };
    });

    const total = grnsWithStatus.length;
    const pageNum = parseInt(page) || 1;
    const limitNum = parseInt(limit) || 20;
    const startIndex = (pageNum - 1) * limitNum;
    const paginatedData = grnsWithStatus.slice(startIndex, startIndex + limitNum);

    res.status(200).json({
      success: true,
      count: paginatedData.length,
      data: paginatedData,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum) || 1
      }
    });
  } catch (error) {
    console.error('❌ Get available GRNs error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Available Purchase Orders for Invoicing
// @route   GET /api/purchase/invoices/available-pos
// @access  Private
const getAvailablePOsForInvoicing = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { search, page = 1, limit = 20 } = req.query;

    // Show POs available for invoicing (GRN optional).
    // Exclude already-invoiced POs at DB level so pagination/search stay correct.
    const where = {
      isActive: true,
      isDeleted: false,
      status: { not: 'Cancelled' },
      OR: [
        { companyId: companyId },
        { companyId: null, createdBy: userId },
      ],
      purchaseInvoices: {
        none: {
          isActive: true,
          isDeleted: false,
          invoiceStatus: { notIn: ['Cancelled'] }
        }
      }
    };

    if (search && search.trim().length >= 1) {
      const q = search.trim();
      where.AND = [
        {
          OR: [
            { orderNumber: { contains: q, mode: 'insensitive' } },
            { supplierName: { contains: q, mode: 'insensitive' } },
            { supplierEmail: { contains: q, mode: 'insensitive' } },
            { supplierPhone: { contains: q, mode: 'insensitive' } },
          ]
        },
      ];
    }

    const [pos, total] = await Promise.all([
      prisma.purchaseOrder.findMany({
        where,
        include: {
          items: true,
          supplier: true,
          location: {
            select: { id: true, name: true, code: true, type: true }
          },
          goodsReceivings: {
            where: {
              isActive: true,
              isDeleted: false,
              status: { in: ['Partially Received', 'Fully Received'] }
            },
            include: {
              items: true
            }
          }
        },
        skip: (parseInt(page, 10) - 1) * parseInt(limit, 10),
        take: parseInt(limit, 10),
        orderBy: {
          orderDate: 'desc'
        }
      }),
      prisma.purchaseOrder.count({ where }),
    ]);

    const posWithStatus = await Promise.all(
      pos.map(async (po) => {
      const receivedQty = await PurchaseInvoice.getReceivedQuantitiesForPurchaseOrder(
        po.id,
        companyId
      );
      const hasReceivedItems = Object.values(receivedQty).some((q) => q > 0);

      // Prefer confirmed received qty; fall back to ordered qty for listing
      const invoiceItems = po.items
        .map((item) => {
          const qty = hasReceivedItems
            ? receivedQty[item.id] || 0
            : item.quantity || 0;
          return {
            ...item,
            quantity: qty,
            unitPrice: item.unitPrice || 0,
            discount: item.discount || 0,
            taxRate: item.taxRate || 0,
            lineTotal:
              qty *
              (item.unitPrice || 0) *
              (1 - (item.discount || 0) / 100) *
              (1 + (item.taxRate || 0) / 100)
          };
        })
        .filter((item) => item.quantity > 0);

      const totalQuantity = invoiceItems.reduce(
        (sum, item) => sum + (item.quantity || 0),
        0
      );
      const invoiceSubtotal = invoiceItems.reduce((sum, item) => {
        const line = (item.quantity || 0) * (item.unitPrice || 0);
        return sum + line;
      }, 0);
      const itemPreview = invoiceItems
        .slice(0, 3)
        .map((item) => item.productName)
        .filter(Boolean)
        .join(', ');

      return {
        id: po.id,
        orderNumber: po.orderNumber,
        supplierId: po.supplierId,
        supplierName: po.supplierName,
        supplierEmail: po.supplierEmail,
        supplierPhone: po.supplierPhone,
        supplierAddress: po.supplierAddress,
        orderDate: po.orderDate,
        expectedDeliveryDate: po.expectedDeliveryDate,
        status: po.status,
        locationId: po.locationId,
        locationName: po.location?.name,
        locationCode: po.location?.code,
        subtotal: po.subtotal,
        totalDiscount: po.totalDiscount,
        totalTax: po.totalTax,
        grandTotal: po.grandTotal,
        notes: po.notes,
        hasInvoice: false,
        invoiceCount: 0,
        invoices: [],
        hasReceivedItems,
        totalQuantity,
        invoiceSubtotal,
        itemCount: invoiceItems.length,
        itemPreview,
        items: invoiceItems,
        supplier: po.supplier
          ? {
              id: po.supplier.id,
              name: po.supplier.name,
              email: po.supplier.email,
              phone: po.supplier.phone,
              address: po.supplier.address
            }
          : null
      };
    })
    );

    res.status(200).json({
      success: true,
      count: posWithStatus.length,
      data: posWithStatus,
      pagination: {
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        total,
        pages: Math.ceil(total / parseInt(limit, 10)) || 1
      }
    });
  } catch (error) {
    console.error('❌ Get available POs error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Print Purchase Invoice
// @route   GET /api/purchase/invoices/:id/print
// @access  Private
const printPurchaseInvoice = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;

    const invoice = await prisma.purchaseInvoice.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      },
      include: {
        items: {
          include: {
            product: {
              select: { id: true, name: true, sku: true }
            }
          }
        },
        supplier: true,
        purchaseOrder: true,
        goodsReceiving: true,
        creator: {
          select: { id: true, firstName: true, lastName: true, email: true }
        }
      }
    });

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: 'Invoice not found'
      });
    }

    res.status(200).json({
      success: true,
      message: 'Purchase invoice data for print',
      data: invoice
    });
  } catch (error) {
    console.error('Print purchase invoice error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// ─── EXPORT CONTROLLERS ──────────────────────────────────────

module.exports = {
  createInvoiceFromGRN,
  createInvoiceFromSources,
  createManualInvoice,
  createInvoiceFromPurchaseOrder,
  postPurchaseInvoice,
  getPurchaseInvoices,
  getPurchaseInvoiceById,
  getPurchaseInvoiceByNumber,
  updatePurchaseInvoice,
  cancelPurchaseInvoice,
  deletePurchaseInvoice,
  getPurchaseInvoiceStats,
  getSupplierPurchaseInvoiceSummary,
  getAvailableGRNsForInvoicing,
  getAvailablePOsForInvoicing,
  printPurchaseInvoice
};