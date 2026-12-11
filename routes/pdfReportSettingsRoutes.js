// routes/pdfReportSettingsRoutes.js

const express = require('express');
const router = express.Router();
const multer = require('multer');
const { protect } = require('../middleware/authMiddleware');
const {
  getPdfReportSettings,
  updatePdfReportSettings,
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

router.get('/', getPdfReportSettings);
router.put(
  '/',
  upload.fields([
    { name: 'logo', maxCount: 1 },
    { name: 'signature', maxCount: 1 },
  ]),
  updatePdfReportSettings
);

module.exports = router;
