const express = require('express');
const router = express.Router();
const { protect } = require('../../middleware/authMiddleware');
const {
  createCreditNote,
  getCreditNotes,
  getCreditNoteById,
  applyCreditNote,
  cancelCreditNote,
  getOpenInvoices,
  getStats,
} = require('../controller/purchaseCreditNoteController');

router.use(protect);

router.get('/stats', getStats);
router.get('/supplier/:supplierId/open-invoices', getOpenInvoices);
router.get('/', getCreditNotes);
router.post('/', createCreditNote);
router.get('/:id', getCreditNoteById);
router.post('/:id/apply', applyCreditNote);
router.post('/:id/cancel', cancelCreditNote);

module.exports = router;
