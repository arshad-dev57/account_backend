const express = require('express');
const router = express.Router();
const prisma = require('../../prisma/client');
const { readStockLedger } = require('../services/stockLedgerService');
const { protect } = require('../../middleware/authMiddleware');
const {
  addStock,
  removeStock,
  getStockHistory,
  getAllStockHistory,
  getTodayMovements,
  updateStockMovement,
  deleteStockMovement,
  getStockReasons,
} = require('../controller/stock_controller');
router.use(protect);

router.get('/ledger', async (req, res, next) => {
  try {
    const companyId = req.user.companyId;
    if (!companyId) return res.status(400).json({ success: false, message: 'Company context required.' });
    const report = await prisma.$transaction(
      (tx) => readStockLedger(tx, companyId, req.query),
      { isolationLevel: 'RepeatableRead' }
    );
    res.json({ success: true, ...report });
  } catch (error) {
    if (!error.statusCode) return next(error);
    res.status(error.statusCode).json({ success: false, message: error.message });
  }
});
router.get('/reasons', getStockReasons);
router.post('/in', addStock);
router.post('/out', removeStock);
router.get('/movements', getAllStockHistory);
router.get('/movements/today', getTodayMovements);
router.get('/history/:productId', getStockHistory);
router.put('/:id', updateStockMovement);
router.delete('/:id', deleteStockMovement);

module.exports = router;