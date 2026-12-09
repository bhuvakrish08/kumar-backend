/**
 * Firestore Schema Definition: password_resets
 * Canonical runtime contract (ISO-8601 strings, scalar IDs).
 */

const SCHEMA_META = {
  _isSchemaSample: true,
  _schemaSystem: 'dossier-firebase-init',
  _schemaVersion: '1.1'
};

module.exports = {
  collection: 'password_resets',
  docId: '_schema',
  description: 'Short-lived 6-digit OTP records for email password reset verification.',
  sourceTables: ['password_resets'],
  buildSampleDocument() {
    const nowIso = new Date().toISOString();
    const expiresAtIso = new Date(Date.now() + 2 * 60 * 1000).toISOString();
    return {
      id: '_schema',
      user_id: '_schema',
      email: 'sample@example.com',
      otp: '000000',
      expires_at: expiresAtIso,
      used: false,
      created_at: nowIso,
      ...SCHEMA_META
    };
  }
};
