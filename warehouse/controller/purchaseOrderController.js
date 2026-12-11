// warehouse/controller/purchaseOrderController.js - COMPLETE CORRECTED

const PurchaseOrder = require('../models/PurchaseOrder');
const prisma = require('../../prisma/client');

const emailSenderService = require('../../services/emailSenderService');

// ============================================================
// ─── PURCHASE ORDER CONTROLLERS ──────────────────────────────
// ============================================================

// @desc    Create Purchase Order
// @route   POST /api/purchase/orders
// @access  Private
const createPurchaseOrder = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const {
      supplierId,
      supplierName,
      supplierEmail,
      supplierPhone,
      supplierAddress,
      orderDate,
      expectedDeliveryDate,
      items,
      notes,
      termsConditions,
      status,
      locationId,
      currencyId,
      exchangeRate,
      exchangeRateDate,
    } = req.body;

    // ─── Validation ──────────────────────────────────────
    const resolvedSupplierId = String(supplierId || '').trim();
    if (!resolvedSupplierId || resolvedSupplierId === 'undefined' || resolvedSupplierId === 'null') {
      return res.status(400).json({
        success: false,
        message: 'Supplier is required'
      });
    }

    if (!items || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Purchase order must have at least one item'
      });
    }

    // ─── Process Items ──────────────────────────────────
    const processedItems = [];
    for (const item of items) {
      let product;

      if (item.productId) {
        product = await prisma.product.findFirst({
          where: {
            id: item.productId,
            companyId: companyId,
            isActive: true
          }
        });
      } else if (item.sku) {
        product = await prisma.product.findFirst({
          where: {
            sku: item.sku,
            companyId: companyId,
            isActive: true
          }
        });
      }

      if (!product) {
        return res.status(404).json({
          success: false,
          message: `Product not found: ${item.productName || item.sku || item.productId}`
        });
      }

      processedItems.push({
        productId: product.id,
        productName: product.name,
        sku: product.sku,
        quantity: item.quantity,
        unitPrice: item.unitPrice || product.costPrice || 0,
        discount: item.discount || 0,
        taxRate: item.taxRate || product.taxRate || 0,
        notes: item.notes || ''
      });
    }

    // ─── Create Purchase Order ──────────────────────────
    // ✅ FIXED: Use createdBy and companyId (NOT userId)
    const orderData = {
      supplierId: resolvedSupplierId,
      supplierName,
      supplierEmail,
      supplierPhone,
      supplierAddress,
      orderDate: orderDate || new Date(),
      expectedDeliveryDate: expectedDeliveryDate || null,
      items: processedItems,
      notes: notes || '',
      termsConditions: termsConditions || '',
      status: status || 'Sent',
      createdBy: userId,      // ✅ Use createdBy
      companyId: companyId,   // ✅ Use companyId
      locationId: locationId || null,
      currencyId: currencyId || null,
      exchangeRate: exchangeRate ?? null,
      exchangeRateDate: exchangeRateDate || null,
    };

    const purchaseOrder = await PurchaseOrder.create(orderData);

    res.status(201).json({
      success: true,
      message: 'Purchase order created successfully',
      data: purchaseOrder
    });
  } catch (error) {
    console.error('Create purchase order error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get All Purchase Orders with Filters
// @route   GET /api/purchase/orders
// @access  Private
const getPurchaseOrders = async (req, res) => {
  try {
    const userId = req.user?.id;
    const companyId = req.user?.companyId;
    const {
      page = 1,
      limit = 20,
      search,
      status,
      supplierId,
      fromDate,
      toDate,
      sortBy = 'createdAt',
      sortOrder = 'desc',
      locationId,
    } = req.query;

    // Company-wide (shared warehouse) + optional location
    const filter = {
      ...(companyId ? { companyId } : {}),
      isActive: true,
      isDeleted: false,
      ...(locationId ? { locationId: String(locationId) } : {}),
    };

    if (search) {
      filter.OR = [
        { orderNumber: { contains: search, mode: 'insensitive' } },
        { supplierName: { contains: search, mode: 'insensitive' } },
        { supplierEmail: { contains: search, mode: 'insensitive' } }
      ];
    }

    if (status && status !== 'all') {
      filter.status = status;
    }

    if (supplierId) {
      filter.supplierId = supplierId;
    }

    if (fromDate || toDate) {
      filter.orderDate = {};
      if (fromDate) filter.orderDate.gte = new Date(fromDate);
      if (toDate) {
        const endDate = new Date(toDate);
        endDate.setHours(23, 59, 59, 999);
        filter.orderDate.lte = endDate;
      }
    }

    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;
    const dir = sortOrder === 'asc' ? 'asc' : 'desc';
    const allowedSort = new Set([
      'createdAt',
      'orderDate',
      'orderNumber',
      'supplierName',
      'status',
      'grandTotal',
    ]);
    const sortField = allowedSort.has(String(sortBy)) ? String(sortBy) : 'createdAt';
    // Newest first; keep createdAt as tie-breaker for same-day document dates
    const orderBy =
      sortField === 'createdAt'
        ? { createdAt: dir }
        : [{ [sortField]: dir }, { createdAt: 'desc' }];

    // ✅ FIXED: Pass companyId to getStats
    const [orders, total, stats] = await Promise.all([
      PurchaseOrder.findAll(filter, { skip, take: limitNum, orderBy }),
      PurchaseOrder.count(filter),
      PurchaseOrder.getStats(companyId, locationId || null)  // ✅ Pass companyId + location
    ]);

    res.status(200).json({
      success: true,
      count: orders.length,
      data: orders,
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
    console.error('Get purchase orders error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Purchase Order by ID
// @route   GET /api/purchase/orders/:id
// @access  Private
const getPurchaseOrderById = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;

    const order = await PurchaseOrder.findById(id);

    if (!order || order.companyId !== companyId) {
      return res.status(404).json({
        success: false,
        message: 'Purchase order not found'
      });
    }

    res.status(200).json({
      success: true,
      data: order
    });
  } catch (error) {
    console.error('Get purchase order error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Purchase Order by Number
// @route   GET /api/purchase/orders/number/:orderNumber
// @access  Private
const getPurchaseOrderByNumber = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { orderNumber } = req.params;

    const order = await PurchaseOrder.findByOrderNumber(orderNumber, companyId);

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Purchase order not found'
      });
    }

    res.status(200).json({
      success: true,
      data: order
    });
  } catch (error) {
    console.error('Get purchase order by number error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Update Purchase Order
// @route   PUT /api/purchase/orders/:id
// @access  Private
const updatePurchaseOrder = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;
    const {
      supplierId,
      supplierName,
      supplierEmail,
      supplierPhone,
      supplierAddress,
      orderDate,
      expectedDeliveryDate,
      items,
      notes,
      termsConditions,
      status,
      currencyId,
      exchangeRate,
      exchangeRateDate,
    } = req.body;

    // ─── Check if order exists ──────────────────────────
    const order = await prisma.purchaseOrder.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      }
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Purchase order not found'
      });
    }

    // ─── Don't allow update if cancelled or approved ────
    if (order.status === 'Cancelled') {
      return res.status(400).json({
        success: false,
        message: 'Cannot update cancelled purchase order'
      });
    }

    if (order.status === 'Approved') {
      return res.status(400).json({
        success: false,
        message: 'Cannot update approved purchase order'
      });
    }

    // ─── Prepare update data ─────────────────────────────
    const updateData = {
      updatedBy: userId,
      ...(supplierId && { supplierId }),
      ...(supplierName && { supplierName }),
      ...(supplierEmail !== undefined && { supplierEmail }),
      ...(supplierPhone !== undefined && { supplierPhone }),
      ...(supplierAddress !== undefined && { supplierAddress }),
      ...(orderDate && { orderDate: new Date(orderDate) }),
      ...(expectedDeliveryDate && { expectedDeliveryDate: new Date(expectedDeliveryDate) }),
      ...(status && { status }),
      ...(notes !== undefined && { notes }),
      ...(termsConditions !== undefined && { termsConditions }),
      ...(currencyId !== undefined && { currencyId }),
      ...(exchangeRate !== undefined && { exchangeRate }),
      ...(exchangeRateDate !== undefined && { exchangeRateDate }),
    };

    // ─── Process items if provided ──────────────────────
    if (items) {
      const processedItems = [];
      for (const item of items) {
        let product;

        if (item.productId) {
          product = await prisma.product.findFirst({
            where: {
              id: item.productId,
              companyId: companyId,
              isActive: true
            }
          });
        } else if (item.sku) {
          product = await prisma.product.findFirst({
            where: {
              sku: item.sku,
              companyId: companyId,
              isActive: true
            }
          });
        }

        if (!product) {
          return res.status(404).json({
            success: false,
            message: `Product not found: ${item.productName || item.sku || item.productId}`
          });
        }

        processedItems.push({
          productId: product.id,
          productName: product.name,
          sku: product.sku,
          quantity: item.quantity,
          unitPrice: item.unitPrice || product.costPrice || 0,
          discount: item.discount || 0,
          taxRate: item.taxRate || product.taxRate || 0,
          notes: item.notes || ''
        });
      }
      updateData.items = processedItems;
    }

    // ─── Update Purchase Order ──────────────────────────
    const updatedOrder = await PurchaseOrder.update(id, updateData);

    res.status(200).json({
      success: true,
      message: 'Purchase order updated successfully',
      data: updatedOrder
    });
  } catch (error) {
    console.error('Update purchase order error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Update Purchase Order Status
// @route   PATCH /api/purchase/orders/:id/status
// @access  Private
const updatePurchaseOrderStatus = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;
    const { status, notes } = req.body;

    if (!status) {
      return res.status(400).json({
        success: false,
        message: 'Status is required'
      });
    }

    // ─── Check if order exists ──────────────────────────
    const order = await prisma.purchaseOrder.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      }
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Purchase order not found'
      });
    }

    // ─── Update Status ──────────────────────────────────
    const updatedOrder = await PurchaseOrder.updateStatus(id, status, userId, notes);

    res.status(200).json({
      success: true,
      message: `Purchase order status updated to ${status}`,
      data: updatedOrder
    });
  } catch (error) {
    console.error('Update purchase order status error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Send Purchase Order (Email)
// @route   POST /api/purchase/orders/:id/send
// @access  Private
const sendPurchaseOrder = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;

    // ─── Check if order exists ──────────────────────────
    const order = await prisma.purchaseOrder.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      },
      include: {
        supplier: true
      }
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Purchase order not found'
      });
    }

    if (order.status === 'Cancelled') {
      return res.status(400).json({
        success: false,
        message: 'Cannot send cancelled purchase order'
      });
    }

    // Email is optional. This endpoint issues the PO (Draft → Sent) without mail.
    const sentOrder = await PurchaseOrder.sendOrder(id, userId);

    res.status(200).json({
      success: true,
      message: order.supplierEmail
        ? `Purchase order issued${order.status === 'Draft' ? ` and marked sent` : ''}`
        : 'Purchase order issued. Add a supplier email to send it later.',
      data: sentOrder
    });
  } catch (error) {
    console.error('Send purchase order error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Cancel Purchase Order
// @route   POST /api/purchase/orders/:id/cancel
// @access  Private
const cancelPurchaseOrder = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;
    const { reason } = req.body;

    // ─── Check if order exists ──────────────────────────
    const order = await prisma.purchaseOrder.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      }
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Purchase order not found'
      });
    }

    if (order.status === 'Cancelled') {
      return res.status(400).json({
        success: false,
        message: 'Purchase order already cancelled'
      });
    }

    // ─── Cancel Order ──────────────────────────────────
    const cancelledOrder = await PurchaseOrder.cancelOrder(id, userId, reason);

    res.status(200).json({
      success: true,
      message: 'Purchase order cancelled successfully',
      data: cancelledOrder
    });
  } catch (error) {
    console.error('Cancel purchase order error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Delete Purchase Order (Soft Delete)
// @route   DELETE /api/purchase/orders/:id
// @access  Private
const deletePurchaseOrder = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;

    // ─── Check if order exists ──────────────────────────
    const order = await prisma.purchaseOrder.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      }
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Purchase order not found'
      });
    }

    if (order.status === 'Approved') {
      return res.status(400).json({
        success: false,
        message: 'Cannot delete approved purchase order'
      });
    }

    // ─── Soft Delete ─────────────────────────────────────
    await PurchaseOrder.softDelete(id, userId);

    res.status(200).json({
      success: true,
      message: 'Purchase order deleted successfully'
    });
  } catch (error) {
    console.error('Delete purchase order error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Purchase Order Stats
// @route   GET /api/purchase/orders/stats
// @access  Private
const getPurchaseOrderStats = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    // ✅ FIXED: Pass companyId instead of userId
    const stats = await PurchaseOrder.getStats(companyId);

    res.status(200).json({
      success: true,
      data: stats
    });
  } catch (error) {
    console.error('Get purchase order stats error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Supplier Purchase Order Summary
// @route   GET /api/purchase/orders/supplier/:supplierId/summary
// @access  Private
const getSupplierPurchaseOrderSummary = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { supplierId } = req.params;

    // ✅ FIXED: Pass companyId first, then supplierId
    const summary = await PurchaseOrder.getSupplierSummary(companyId, supplierId);

    res.status(200).json({
      success: true,
      data: summary
    });
  } catch (error) {
    console.error('Get supplier purchase order summary error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Get Purchase Order Summary
// @route   GET /api/purchase/orders/summary
// @access  Private
const getPurchaseOrderSummary = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    // ✅ FIXED: Pass companyId instead of userId
    const summary = await PurchaseOrder.getSummary(companyId);

    res.status(200).json({
      success: true,
      data: summary
    });
  } catch (error) {
    console.error('Get purchase order summary error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// @desc    Send Purchase Order with Invoice (Email with PDF)
// @route   POST /api/purchase/orders/:id/send-with-invoice
// @access  Private
const sendPurchaseOrderWithInvoice = async (req, res) => {
  try {
    const userId = req.user.id;
    const companyId = (req.method === 'GET' || req.method === 'HEAD') ? (req.companyIdFilter ?? req.user.companyId) : req.user.companyId;
    const { id } = req.params;

    // ─── Check if order exists ──────────────────────────
    const order = await prisma.purchaseOrder.findFirst({
      where: {
        id: id,
        companyId: companyId,
        isActive: true,
        isDeleted: false
      },
      include: {
        supplier: true,
        items: true
      }
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Purchase order not found'
      });
    }

    if (order.status === 'Cancelled') {
      return res.status(400).json({
        success: false,
        message: 'Cannot send cancelled purchase order'
      });
    }

    if (!order.supplierEmail) {
      return res.status(400).json({
        success: false,
        message: 'Supplier email is not configured'
      });
    }

    // ─── Fetch user company details ─────────────────────────
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        organizationName: true,
        address: true,
        contactNo: true,
        phone: true,
        email: true,
        businessDetails: true
      }
    });

    const businessDetails = user?.businessDetails || {};
    const companyName = user?.organizationName || 'WarehousePro';
    const companyLogo = businessDetails.logo || '';
    const companyAddress = user?.address || '';
    const companyPhone = user?.contactNo || user?.phone || '';
    const companyEmail = user?.email || '';

    // ─── Generate PDF invoice (using frontend PDF generation logic) ─────
    // For now, we'll send the email without PDF attachment
    // In production, you would generate PDF on backend or receive it from frontend
    
    // ─── Send Order with Invoice ──────────────────────────────
    const orderData = {
      orderNumber: order.orderNumber,
      orderDate: order.orderDate,
      expectedDeliveryDate: order.expectedDeliveryDate,
      supplierName: order.supplierName,
      grandTotal: order.grandTotal,
      companyName,
      companyLogo,
      companyAddress,
      companyPhone,
      companyEmail
    };

    // Send email using the new reusable email service
    await emailSenderService.sendPurchaseOrderEmail(order.supplierEmail, orderData, null);

    const sentOrder = await PurchaseOrder.sendOrder(id, userId);

    res.status(200).json({
      success: true,
      message: `Purchase order sent to ${order.supplierEmail}`,
      data: sentOrder
    });
  } catch (error) {
    console.error('Send purchase order with invoice error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// ─── EXPORT CONTROLLERS ──────────────────────────────────────

module.exports = {
  createPurchaseOrder,
  getPurchaseOrders,
  getPurchaseOrderById,
  getPurchaseOrderByNumber,
  updatePurchaseOrder,
  updatePurchaseOrderStatus,
  sendPurchaseOrder,
  sendPurchaseOrderWithInvoice,
  cancelPurchaseOrder,
  deletePurchaseOrder,
  getPurchaseOrderStats,
  getSupplierPurchaseOrderSummary,
  getPurchaseOrderSummary
};