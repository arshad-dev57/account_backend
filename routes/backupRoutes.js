'use strict';

const path = require('path');
const fs = require('fs');
const multer = require('multer');
const router = require('express').Router();
const { protect } = require('../middleware/authMiddleware');
const ctrl = require('../controllers/backupController');

const uploadDir = process.env.BACKUP_TMP_DIR
  || path.join(__dirname, '..', 'tmp', 'backups', 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

const maxMb = Number(process.env.BACKUP_UPLOAD_MAX_MB || 512);
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const safe = String(file.originalname || 'backup.zip')
        .replace(/[^\w.\-]+/g, '_')
        .slice(0, 80);
      cb(null, `upload-${Date.now()}-${safe}`);
    },
  }),
  limits: { fileSize: Math.max(1, maxMb) * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const name = String(file.originalname || '').toLowerCase();
    const ok = name.endsWith('.zip')
      || file.mimetype === 'application/zip'
      || file.mimetype === 'application/x-zip-compressed'
      || file.mimetype === 'application/octet-stream';
    cb(ok ? null : new Error('Only ZIP backup files are allowed'), ok);
  },
});

router.use(protect);

router.get('/companies', ctrl.listBackupCompanies);
router.post('/', ctrl.createCompanyBackup);
router.get('/', ctrl.listCompanyBackups);
router.post('/upload', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? `Backup file is too large (max ${maxMb} MB)`
      : err.message || 'Upload failed';
    return res.status(400).json({ success: false, message });
  });
}, ctrl.uploadCompanyBackup);
router.get('/:id', ctrl.getCompanyBackup);
router.get('/:id/download', ctrl.downloadCompanyBackup);
router.post('/:id/validate', ctrl.validateCompanyBackup);
router.post('/:id/restore', ctrl.restoreCompanyBackupHandler);
router.delete('/:id', ctrl.deleteCompanyBackup);

module.exports = router;
