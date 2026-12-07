const PurchaseCreditNote = require('../models/PurchaseCreditNote');
const prisma = require('../../prisma/client');

const createCreditNote = async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const userId = req.user.id;
    const {
      supplierId,
      purchaseInvoiceId,
      amount,
      reasonType,
      reason,
      notes,
      creditDate,
      applyToInvoice,
    } = req.body;

    if (!supplierId) {
      return res.status(400).json({ success: false, message: 'Supplier is required' });
    }
    if (!amount || Number(amount) <= 0) {
      return res.status(400).json({ success: false, message: 'Credit amount must be greater than zero' });
    }

    const note = await PurchaseCreditNote.create({
      supplierId,
      purchaseInvoiceId,
      amount: Number(amount),
      reasonType,
      reason,
      notes,
      creditDate,
      applyToInvoice,
      createdBy: userId,
      companyId,
    });

    res.status(201).json({
      success: true,
      message: 'Purchase credit note issued',
      data: note,
    });
  } catch (error) {
    console.error('Create purchase credit note error:', error);
    res.status(400).json({ success: false, message: error.message || 'Server error' });
  }
};

const getCreditNotes = async (req, res) => {
  try {
    const companyId = req.companyIdFilter ?? req.user.companyId;
    const {
      page = 1,
      limit = 20,
      search,
      status,
      supplierId,
    } = req.query;

    const filter = { companyId };
    if (status && status !== 'all') filter.status = status;
    if (supplierId) filter.supplierId = supplierId;
    if (search) {
      filter.OR = [
        { creditNumber: { contains: search, mode: 'insensitive' } },
        { supplierName: { contains: search, mode: 'insensitive' } },
        { purchaseInvoiceNumber: { contains: search, mode: 'insensitive' } },
      ];
    }

    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    const skip = (pageNum - 1) * limitNum;

    const [rows, total, stats] = await Promise.all([
      PurchaseCreditNote.findAll(filter, { skip, take: limitNum }),
      PurchaseCreditNote.count(filter),
      PurchaseCreditNote.getStats(companyId),
    ]);

    res.json({
      success: true,
      data: rows,
      stats,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum) || 1,
        hasNext: pageNum * limitNum < total,
        hasPrev: pageNum > 1,
      },
    });
  } catch (error) {
    console.error('Get purchase credit notes error:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

const getCreditNoteById = async (req, res) => {
  try {
    const companyId = req.companyIdFilter ?? req.user.companyId;
    const note = await PurchaseCreditNote.findById(req.params.id, companyId);
    if (!note) {
      return res.status(404).json({ success: false, message: 'Credit note not found' });
    }
    res.json({ success: true, data: note });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

const applyCreditNote = async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const { invoiceId, amount } = req.body;
    if (!invoiceId) {
      return res.status(400).json({ success: false, message: 'Invoice is required' });
    }
    const note = await PurchaseCreditNote.apply(
      req.params.id,
      invoiceId,
      amount != null ? Number(amount) : undefined,
      req.user.id,
      companyId
    );
    res.json({ success: true, message: 'Credit applied to invoice', data: note });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message || 'Server error' });
  }
};

const cancelCreditNote = async (req, res) => {
  try {
    const note = await PurchaseCreditNote.cancel(
      req.params.id,
      req.user.id,
      req.user.companyId,
      req.body.reason || ''
    );
    res.json({ success: true, message: 'Credit note cancelled', data: note });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message || 'Server error' });
  }
};

const getOpenInvoices = async (req, res) => {
  try {
    const companyId = req.companyIdFilter ?? req.user.companyId;
    const invoices = await prisma.purchaseInvoice.findMany({
      where: {
        companyId,
        supplierId: req.params.supplierId,
        isActive: true,
        isDeleted: false,
        invoiceStatus: { notIn: ['Cancelled', 'Draft'] },
        outstanding: { gt: 0 },
      },
      select: {
        id: true,
        invoiceNumber: true,
        invoiceDate: true,
        grandTotal: true,
        paidAmount: true,
        outstanding: true,
        invoiceStatus: true,
        paymentStatus: true,
      },
      orderBy: { invoiceDate: 'desc' },
      take: 50,
    });
    res.json({ success: true, data: invoices });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

const getStats = async (req, res) => {
  try {
    const companyId = req.companyIdFilter ?? req.user.companyId;
    const stats = await PurchaseCreditNote.getStats(companyId);
    res.json({ success: true, data: stats });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

module.exports = {
  createCreditNote,
  getCreditNotes,
  getCreditNoteById,
  applyCreditNote,
  cancelCreditNote,
  getOpenInvoices,
  getStats,
};
