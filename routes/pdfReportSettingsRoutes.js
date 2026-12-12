// routes/pdfReportSettingsRoutes.js

const express = require('express');
const router = express.Router();
const multer = require('multer');
const { protect } = require('../middleware/authMiddleware');
const {
  getPdfReportSettings,
  updatePdfReportSettings,
  getPurchasePdfSettings,
  updatePurchasePdfSettings,
  salesPrintLayout,
  balanceSheetPrintLayout,
} = require('../controllers/pdfReportSettingsController');

// Memory storage — Cloudinary is optional. Text-only saves (layout, etc.)
// must never require CLOUDINARY_* env vars.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    // Drawn signatures / logos are often sent as data: URLs in text fields
    fieldSize: 12 * 1024 * 1024,
  },
});

router.use(protect);

const uploadAssets = upload.fields([
  { name: 'logo', maxCount: 1 },
  { name: 'signature', maxCount: 1 },
]);

router.get('/', getPdfReportSettings);
router.put('/', uploadAssets, updatePdfReportSettings);
router.get('/purchase', getPurchasePdfSettings);
router.put('/purchase', uploadAssets, updatePurchasePdfSettings);
router.get('/sales-layout', salesPrintLayout);
router.put('/sales-layout', upload.none(), salesPrintLayout);
router.get('/balance-sheet-layout', balanceSheetPrintLayout);
router.put('/balance-sheet-layout', upload.none(), balanceSheetPrintLayout);

module.exports = router;
