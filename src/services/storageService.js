/**
 * Firebase Storage Service
 *
 * Replaces ephemeral local disk storage (Multer diskStorage /uploads) with
 * Google Cloud / Firebase Storage for stateless Cloud Run deployment.
 *
 * Features:
 * - Strict MIME type and file extension allowlist (images + PDFs)
 * - Configurable max upload limit (default 10MB)
 * - Organized tenant-scoped storage paths: users/{userId}/{category}/{entityId}/...
 * - Private authenticated download streaming & signed URL support
 * - File deletion, replacement, metadata preservation, and URL import support
 */

const path = require('path');
const crypto = require('crypto');
const { getStorageBucket, isFirebaseConfigured } = require('../../config/firebase');

const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 10 * 1024 * 1024); // 10 MB

const ALLOWED_MIME_EXTENSIONS = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/gif': ['.gif'],
  'image/webp': ['.webp'],
  'application/pdf': ['.pdf']
};

const EXTENSION_MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf'
};

function sanitizeSegment(segment, fallback = 'item') {
  const cleaned = String(segment || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || fallback;
}

function validateFile({ originalname = '', mimetype = '', size = 0 }, { allowPdf = false } = {}) {
  const normalizedMime = String(mimetype || '').toLowerCase().trim();
  const ext = path.extname(originalname || '').toLowerCase();

  const allowedExtsForMime = ALLOWED_MIME_EXTENSIONS[normalizedMime];
  if (!allowedExtsForMime) {
    throw new Error(
      allowPdf
        ? 'Unsupported file type. Only JPEG, PNG, GIF, WEBP images and PDF documents are allowed.'
        : 'Only image files (JPEG, PNG, GIF, WEBP) are allowed!'
    );
  }

  if (!allowPdf && normalizedMime === 'application/pdf') {
    throw new Error('Only image files (JPEG, PNG, GIF, WEBP) are allowed!');
  }

  if (ext && !allowedExtsForMime.includes(ext)) {
    throw new Error(`File extension "${ext}" does not match declared MIME type "${normalizedMime}".`);
  }

  if (size > MAX_UPLOAD_BYTES) {
    throw new Error(`File exceeds maximum allowed size of ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))}MB.`);
  }

  return {
    ext: ext || allowedExtsForMime[0],
    mimetype: normalizedMime
  };
}

function buildStoragePath({ userId, category = 'contacts', entityId = 'general', originalname = 'file.jpg', ext = '' }) {
  const safeUserId = sanitizeSegment(userId, 'anonymous');
  const safeCategory = sanitizeSegment(category, 'documents');
  const safeEntityId = sanitizeSegment(entityId, 'general');

  const resolvedExt = ext || path.extname(originalname || '').toLowerCase() || '.bin';
  const baseName = sanitizeSegment(path.basename(originalname || 'upload', resolvedExt), 'file').slice(0, 60);
  const uniqueSuffix = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

  return `users/${safeUserId}/${safeCategory}/${safeEntityId}/${uniqueSuffix}_${baseName}${resolvedExt}`;
}

/**
 * Uploads an in-memory buffer directly to Firebase Storage.
 */
async function uploadBuffer({
  userId,
  category = 'contacts',
  entityId = 'photos',
  buffer,
  originalname,
  mimetype,
  allowPdf = false,
  customMetadata = {}
}) {
  if (!userId) {
    throw new Error('Authenticated userId is required for file uploads.');
  }
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Upload buffer is empty.');
  }

  const { ext, mimetype: validMime } = validateFile(
    { originalname, mimetype, size: buffer.length },
    { allowPdf }
  );

  const storagePath = buildStoragePath({
    userId,
    category,
    entityId,
    originalname,
    ext
  });

  const bucket = getStorageBucket();
  const file = bucket.file(storagePath);

  await file.save(buffer, {
    resumable: false,
    contentType: validMime,
    metadata: {
      contentType: validMime,
      cacheControl: 'private, max-age=3600',
      metadata: {
        ownerUserId: String(userId),
        category: String(category),
        entityId: String(entityId),
        originalName: String(originalname || ''),
        uploadedAt: new Date().toISOString(),
        ...customMetadata
      }
    }
  });

  // Never make confidential files public ACL; serve via authenticated proxy or short-lived signed URL
  const encodedPath = encodeURIComponent(storagePath);
  const proxyRelativeUrl = `/api/v1/upload/files/${encodedPath}`;

  return {
    storagePath,
    filename: path.basename(storagePath),
    contentType: validMime,
    size: buffer.length,
    relativeUrl: proxyRelativeUrl
  };
}

/**
 * Replaces an existing file in Firebase Storage with a new upload, deleting the previous object if owned.
 */
async function replaceFile({ oldStoragePath, userId, ...uploadParams }) {
  const uploaded = await uploadBuffer({ userId, ...uploadParams });
  if (oldStoragePath && oldStoragePath.startsWith(`users/${sanitizeSegment(userId)}/`)) {
    await deleteFile(oldStoragePath, userId).catch((err) => {
      console.warn('[FirebaseStorage] Non-fatal warning removing old file:', err.message);
    });
  }
  return uploaded;
}

/**
 * Deletes an object from Firebase Storage after verifying owner path scope.
 */
async function deleteFile(storagePath, userId) {
  if (!storagePath) return { deleted: false };
  const normalized = String(storagePath).replace(/^\/+/, '');
  if (userId && !normalized.startsWith(`users/${sanitizeSegment(userId)}/`)) {
    throw new Error('Unauthorized storage path deletion attempt.');
  }

  const bucket = getStorageBucket();
  const file = bucket.file(normalized);
  const [exists] = await file.exists();
  if (!exists) return { deleted: false, reason: 'not_found' };

  await file.delete();
  return { deleted: true, storagePath: normalized };
}

/**
 * Fetches metadata & verifies owner before allowing access.
 */
async function getOwnedFileHandle(storagePath, userId) {
  const normalized = decodeURIComponent(String(storagePath || '')).replace(/^\/+/, '');
  const expectedPrefix = `users/${sanitizeSegment(userId)}/`;
  if (!normalized.startsWith(expectedPrefix)) {
    const err = new Error('Forbidden: You do not have permission to access this file.');
    err.statusCode = 403;
    throw err;
  }

  const bucket = getStorageBucket();
  const file = bucket.file(normalized);
  const [exists] = await file.exists();
  if (!exists) {
    const err = new Error('File not found.');
    err.statusCode = 404;
    throw err;
  }

  const [metadata] = await file.getMetadata();
  if (metadata?.metadata?.ownerUserId && String(metadata.metadata.ownerUserId) !== String(userId)) {
    const err = new Error('Forbidden: File owner mismatch.');
    err.statusCode = 403;
    throw err;
  }

  return { file, metadata, storagePath: normalized };
}

/**
 * Generates a short-lived signed read URL (requires service account signing credentials or IAM signBlob).
 */
async function getSignedDownloadUrl(storagePath, userId, expiresMinutes = 15) {
  const { file } = await getOwnedFileHandle(storagePath, userId);
  const [url] = await file.getSignedUrl({
    version: 'v4',
    action: 'read',
    expires: Date.now() + expiresMinutes * 60 * 1000
  });
  return url;
}

/**
 * Streams a private Firebase Storage file to an Express response with appropriate headers.
 */
async function streamOwnedFile(storagePath, userId, res) {
  const { file, metadata } = await getOwnedFileHandle(storagePath, userId);
  res.setHeader('Content-Type', metadata.contentType || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  if (metadata.size) {
    res.setHeader('Content-Length', metadata.size);
  }
  return new Promise((resolve, reject) => {
    const stream = file.createReadStream();
    stream.on('error', reject);
    stream.on('end', resolve);
    stream.pipe(res);
  });
}

module.exports = {
  MAX_UPLOAD_BYTES,
  ALLOWED_MIME_EXTENSIONS,
  EXTENSION_MIME_MAP,
  validateFile,
  buildStoragePath,
  uploadBuffer,
  replaceFile,
  deleteFile,
  getOwnedFileHandle,
  getSignedDownloadUrl,
  streamOwnedFile,
  isFirebaseConfigured
};
