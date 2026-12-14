/**
 * Dry-Run Audit of Firestore Users for Traditional Bcrypt + JWT Authentication
 *
 * Read-only audit script verifying which existing Firestore users possess valid
 * bcrypt password hashes, preserving existing application user IDs, roles,
 * permissions, and account status without modifying any Firestore or Auth data.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const { getDb } = require('../config/firebase');
const {
  isUserAccountDisabled,
  selectValidBcryptHash
} = require('../utils/tokenUtils');

function redactEmail(email) {
  const str = String(email || '').trim().toLowerCase();
  const parts = str.split('@');
  if (parts.length !== 2) return '***';
  return `${parts[0].slice(0, 1) || '*'}***@${parts[1]}`;
}

function isSyntheticTestUser(doc) {
  if (!doc) return false;
  if (doc._isSyntheticTest === true || doc.is_synthetic_test === true) return true;
  const email = String(doc.email || '').trim().toLowerCase();
  const username = String(doc.username || '').trim().toLowerCase();
  if (email.endsWith('@test.local') || email.endsWith('@dossier-test.invalid')) return true;
  return /^(smoke_|auth_|s12_|eval_|synthetic_)/.test(username);
}

async function auditUserPasswordHashes({ includeSynthetic = false, db: injectedDb = null } = {}) {
  const db = injectedDb || getDb();
  const snap = await db.collection('users').get();

  const docs = snap.docs
    .filter((d) => !(d.id === '_schema' || d.data()?._isSchemaSample === true))
    .map((d) => ({ _docId: d.id, ...d.data() }));

  const skippedSyntheticCount = includeSynthetic ? 0 : docs.filter(isSyntheticTestUser).length;
  const targetDocs = includeSynthetic ? docs : docs.filter((u) => !isSyntheticTestUser(u));

  const report = {
    mode: 'READ_ONLY_AUDIT',
    discoveredCount: targetDocs.length,
    skippedSyntheticCount,
    validBcryptCount: 0,
    requiresPasswordResetCount: 0,
    disabledCount: 0,
    entries: []
  };

  for (const user of targetDocs) {
    const validHash = selectValidBcryptHash(user);
    const disabled = isUserAccountDisabled(user);
    if (disabled) report.disabledCount++;
    if (validHash) report.validBcryptCount++;
    else report.requiresPasswordResetCount++;

    report.entries.push({
      docId: user._docId,
      appUserId: user.id !== undefined ? user.id : user._docId,
      emailRedacted: redactEmail(user.email_lower || user.email),
      role: user.role || (user.is_demo_account ? 'demo' : 'owner'),
      permissionsCount: Array.isArray(user.permissions) ? user.permissions.length : 0,
      disabled,
      hasUsableBcryptHash: Boolean(validHash),
      status: validHash ? 'READY_FOR_JWT_LOGIN' : 'PASSWORD_RESET_REQUIRED'
    });
  }

  return report;
}

if (require.main === module) {
  const includeSynthetic = process.argv.includes('--include-synthetic');
  auditUserPasswordHashes({ includeSynthetic })
    .then((report) => {
      console.log('=== Traditional JWT Password Hash Compatibility Audit ===');
      console.log(JSON.stringify(report, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('❌ Audit error:', err.message);
      process.exit(1);
    });
}

module.exports = { auditUserPasswordHashes };
