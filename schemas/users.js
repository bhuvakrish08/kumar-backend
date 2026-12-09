/**
 * Firestore Schema Definition: users
 * Canonical runtime contract (ISO-8601 timestamps, scalar IDs, bcrypt hashes).
 */

const SCHEMA_META = {
  _isSchemaSample: true,
  _schemaSystem: 'dossier-firebase-init',
  _schemaVersion: '1.1'
};

module.exports = {
  collection: 'users',
  docId: '_schema',
  description: 'User accounts, credentials metadata, phone region preferences, active state, and demo flag.',
  sourceTables: ['users'],
  buildSampleDocument() {
    const nowIso = new Date().toISOString();
    return {
      id: '_schema',
      username: 'sample_user',
      username_lower: 'sample_user',
      email: 'sample@example.com',
      email_lower: 'sample@example.com',
      full_name: 'Sample User',
      name: 'Sample User',
      mobile_no: '+15550100000',
      phone_region: 'US',
      password: '__SCHEMA_TEMPLATE_ONLY__',
      password_hash: '__SCHEMA_TEMPLATE_ONLY__',
      firebase_uid: null,
      role: 'owner',
      is_demo_account: false,
      isActive: true,
      created_at: nowIso,
      updated_at: nowIso,
      ...SCHEMA_META
    };
  }
};
