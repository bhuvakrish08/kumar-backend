/**
 * Non-Destructive Legacy Uploads / External Media -> Firebase Storage Migration Script
 *
 * Audits `contacts.photo_url` (and local `backend/uploads/*`), downloads/reads
 * images or PDFs without deleting original source assets, uploads to owner-scoped
 * Firebase Storage paths (`users/{owner_user_id}/contacts/{contact_id}/...`),
 * verifies object presence, updates references cleanly, and generates a report.
 *
 * Usage:
 *   node backend/scripts/migrate_uploads_to_firebase_storage.js [--dry-run]
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { getPool } = require('../db');
const { getUploadDir } = require('../lib/uploadConfig');
const { getDb, getStorageBucket, isFirebaseConfigured } = require('../config/firebase');
const { uploadBuffer } = require('../src/services/storageService');

const DRY_RUN = process.argv.includes('--dry-run');

const EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf'
};

function fetchRemoteBuffer(urlStr) {
  return new Promise((resolve, reject) => {
    const client = urlStr.startsWith('https://') ? https : http;
    client.get(urlStr, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(fetchRemoteBuffer(res.headers.location));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        return reject(new Error(`HTTP ${res.statusCode} fetching ${urlStr}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        buffer: Buffer.concat(chunks),
        contentType: (res.headers['content-type'] || '').split(';')[0].trim()
      }));
    }).on('error', reject);
  });
}

async function runStorageMigration() {
  const startedAt = new Date().toISOString();
  const canWrite = !DRY_RUN && isFirebaseConfigured();

  console.log(`📦 Auditing contact media & uploads for Firebase Storage migration (mode: ${canWrite ? 'LIVE' : 'DRY RUN'})...`);

  const pool = getPool();
  const uploadDir = getUploadDir();
  const localFiles = fs.existsSync(uploadDir)
    ? fs.readdirSync(uploadDir).filter((f) => f !== '.gitkeep')
    : [];

  const [photoRows] = await pool.query(
    "SELECT id, owner_user_id, first_name, last_name, photo_url FROM contacts WHERE photo_url IS NOT NULL AND TRIM(photo_url) != ''"
  );

  const report = {
    startedAt,
    mode: canWrite ? 'LIVE_STORAGE_UPLOAD' : 'DRY_RUN_AUDIT',
    localUploadsDir: uploadDir,
    localFilesFound: localFiles.length,
    contactsWithPhotoUrl: photoRows.length,
    migrated: [],
    skippedAlreadyFirebase: [],
    failed: []
  };

  const db = canWrite ? getDb() : null;
  const bucket = canWrite ? getStorageBucket() : null;

  for (const row of photoRows) {
    const rawUrl = String(row.photo_url).trim();
    if (rawUrl.startsWith('/api/v1/upload/files/') || rawUrl.startsWith('users/') || rawUrl.startsWith('gs://')) {
      report.skippedAlreadyFirebase.push({ contactId: row.id, photo_url: rawUrl });
      continue;
    }

    try {
      let buffer = null;
      let originalname = 'photo.jpg';
      let mimetype = 'image/jpeg';

      if (rawUrl.startsWith('/uploads/') || rawUrl.includes('/uploads/')) {
        const filename = path.basename(rawUrl.split('?')[0]);
        const localPath = path.join(uploadDir, filename);
        if (!fs.existsSync(localPath)) {
          throw new Error(`Local upload file not found: ${localPath}`);
        }
        buffer = fs.readFileSync(localPath);
        originalname = filename;
        const ext = path.extname(filename).toLowerCase();
        mimetype = EXT_TO_MIME[ext] || 'image/jpeg';
      } else if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
        const fetched = await fetchRemoteBuffer(rawUrl);
        buffer = fetched.buffer;
        const urlPath = new URL(rawUrl).pathname;
        originalname = path.basename(urlPath) || 'migrated_asset.jpg';
        const ext = path.extname(originalname).toLowerCase();
        mimetype = fetched.contentType || EXT_TO_MIME[ext] || 'image/jpeg';
      } else {
        throw new Error(`Unrecognized photo_url format: ${rawUrl}`);
      }

      if (!canWrite) {
        report.migrated.push({
          contactId: row.id,
          ownerUserId: row.owner_user_id,
          sourceUrl: rawUrl,
          sizeBytes: buffer.length,
          mimetype,
          status: 'DRY_RUN_READY'
        });
        continue;
      }

      const uploaded = await uploadBuffer({
        userId: row.owner_user_id,
        category: 'contacts',
        entityId: String(row.id),
        buffer,
        originalname,
        mimetype,
        allowPdf: true,
        customMetadata: { migratedFrom: rawUrl }
      });

      const [exists] = await bucket.file(uploaded.storagePath).exists();
      if (!exists) {
        throw new Error(`Verification failed: uploaded file missing at ${uploaded.storagePath}`);
      }

      // Update Firestore contact reference (never deletes MySQL or original source file)
      await db.collection('contacts').doc(String(row.id)).set({
        photo_url: uploaded.relativeUrl,
        legacy_photo_url: rawUrl,
        updated_at: new Date().toISOString()
      }, { merge: true });

      report.migrated.push({
        contactId: row.id,
        ownerUserId: row.owner_user_id,
        sourceUrl: rawUrl,
        storagePath: uploaded.storagePath,
        newRelativeUrl: uploaded.relativeUrl,
        verified: true
      });
    } catch (err) {
      report.failed.push({
        contactId: row.id,
        sourceUrl: rawUrl,
        error: err.message
      });
    }
  }

  report.completedAt = new Date().toISOString();
  const reportPath = path.join(__dirname, '..', '..', 'STORAGE_MIGRATION_REPORT.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

  console.log(`✅ Storage audit/migration finished. Contacts inspected: ${photoRows.length}, local files: ${localFiles.length}, failed: ${report.failed.length}`);
  console.log(`📄 Report saved to ${reportPath}`);
  process.exit(report.failed.length > 0 ? 1 : 0);
}

runStorageMigration().catch((err) => {
  console.error('❌ Storage migration fatal error:', err);
  process.exit(1);
});
