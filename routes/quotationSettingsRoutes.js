// routes/quotationSettingsRoutes.js

const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const {
  getQuotationSettings,
  updateQuotationSettings,
} = require('../controllers/quotationSettingsController');

router.use(protect);

router.get('/', getQuotationSettings);
router.put('/', updateQuotationSettings);

module.exports = router;
