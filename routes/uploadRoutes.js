/**
 * Upload Routes — Firebase Storage & Local Fallback
 *
 * Cloud Run containers have an ephemeral filesystem, so production uploads
 * stream directly from Multer memoryStorage into Firebase Storage under
 * owner-scoped paths (`users/{userId}/{category}/{entityId}/...`).
 *
 * When Firebase Storage credentials/emulator are not yet configured locally,
 * preserves clean Multer disk fallback into UPLOAD_DIR without failing.
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { requireAuth } = require('../middleware/verifyFirebaseToken');
const { getUploadDir } = require('../lib/uploadConfig');
const {
  MAX_UPLOAD_BYTES,
  uploadBuffer,
  deleteFile,
  streamOwnedFile,
  getSignedDownloadUrl,
  isFirebaseConfigured
} = require('../src/services/storageService');

const memoryStorage = multer.memoryStorage();

const fileFilter = (req, file, cb) => {
  const allowPdf = req.query.allowPdf === 'true' || req.body?.category === 'documents';
  const mime = String(file.mimetype || '').toLowerCase();
  if (mime.startsWith('image/') || (allowPdf && mime === 'application/pdf')) {
    cb(null, true);
  } else {
    cb(new Error(allowPdf
      ? 'Only image files (JPEG, PNG, GIF, WEBP) and PDF documents are allowed!'
      : 'Only image files (JPEG, PNG, GIF, WEBP) are allowed!'
    ), false);
  }
};

const upload = multer({
  storage: memoryStorage,
  fileFilter,
  limits: { fileSize: MAX_UPLOAD_BYTES }
});

// POST /api/v1/upload - Upload Image / Document to Firebase Storage (or local fallback if unconfigured)
router.post('/', requireAuth, (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: `Upload error: ${err.message}` });
    } else if (err) {
      return res.status(400).json({ error: err.message });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'Please select an image file to upload' });
    }

    try {
      const userId = req.user.id;
      const category = req.body?.category || 'contacts';
      const entityId = req.body?.contact_id || req.body?.entity_id || 'photos';
      const allowPdf = req.query.allowPdf === 'true' || category === 'documents';

      const useFirebaseStorage =
        process.env.STORAGE_BACKEND === 'firebase' ||
        (process.env.STORAGE_BACKEND !== 'local' && isFirebaseConfigured());

      if (useFirebaseStorage) {
        const result = await uploadBuffer({
          userId,
          category,
          entityId,
          buffer: req.file.buffer,
          originalname: req.file.originalname,
          mimetype: req.file.mimetype,
          allowPdf
        });

        const host = req.get('host');
        const protocol = req.protocol;
        const fileUrl = `${protocol}://${host}${result.relativeUrl}`;

        return res.json({
          message: 'File uploaded to Firebase Storage successfully',
          storage: 'firebase',
          storagePath: result.storagePath,
          url: fileUrl,
          relativeUrl: result.relativeUrl,
          filename: result.filename,
          contentType: result.contentType,
          size: result.size
        });
      }

      // Local development fallback when Firebase credentials aren't set yet
      const uploadDir = getUploadDir();
      const ext = path.extname(req.file.originalname);
      const sanitizedName = path.basename(req.file.originalname, ext).replace(/[^a-zA-Z0-9]/g, '_');
      const filename = `${Date.now()}_${sanitizedName}${ext}`;
      const targetPath = path.join(uploadDir, filename);
      fs.writeFileSync(targetPath, req.file.buffer);

      const host = req.get('host');
      const protocol = req.protocol;
      const fileUrl = `${protocol}://${host}/uploads/${filename}`;

      return res.json({
        message: 'Image uploaded successfully',
        storage: 'local',
        url: fileUrl,
        relativeUrl: `/uploads/${filename}`,
        filename
      });
    } catch (uploadErr) {
      console.error('[UploadRoute] Upload error:', uploadErr);
      return res.status(400).json({ error: uploadErr.message || 'Upload failed' });
    }
  });
});

// GET /api/v1/upload/files/:encodedPath - Authenticated private file stream
router.get('/files/:encodedPath', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const storagePath = decodeURIComponent(req.params.encodedPath);

    if (req.query.signed === 'true') {
      const signedUrl = await getSignedDownloadUrl(storagePath, userId, 15);
      return res.json({ url: signedUrl, expiresInMinutes: 15 });
    }

    await streamOwnedFile(storagePath, userId, res);
  } catch (err) {
    const status = err.statusCode || 500;
    if (!res.headersSent) {
      return res.status(status).json({ error: err.message || 'Failed to read file' });
    }
  }
});

// DELETE /api/v1/upload/files/:encodedPath - Owner-scoped file deletion
router.delete('/files/:encodedPath', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const storagePath = decodeURIComponent(req.params.encodedPath);
    const result = await deleteFile(storagePath, userId);
    if (!result.deleted) {
      return res.status(404).json({ error: 'File not found' });
    }
    return res.json({ message: 'File deleted successfully', storagePath: result.storagePath });
  } catch (err) {
    const status = err.message.includes('Unauthorized') ? 403 : 500;
    return res.status(status).json({ error: err.message || 'Failed to delete file' });
  }
});

module.exports = router;
