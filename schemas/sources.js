/**
 * Firestore Schema Definition: sources
 * Canonical runtime contract (ISO-8601 timestamps, scalar IDs).
 */

const SCHEMA_META = {
  _isSchemaSample: true,
  _schemaSystem: 'dossier-firebase-init',
  _schemaVersion: '1.1'
};

module.exports = {
  collection: 'sources',
  docId: '_schema',
  description: 'Owner-scoped contact source/tag labels with maintained contact counts.',
  sourceTables: ['sources'],
  buildSampleDocument() {
    const nowIso = new Date().toISOString();
    return {
      id: '_schema',
      owner_user_id: '_schema',
      created_by: '_schema',
      name: 'Sample Conference',
      name_lower: 'sample conference',
      contact_count: 1,
      created_at: nowIso,
      updated_at: nowIso,
      ...SCHEMA_META
    };
  }
};
