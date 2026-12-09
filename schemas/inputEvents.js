/**
 * Firestore Schema Definition: input_events
 * Canonical runtime contract (ISO-8601 strings, scalar IDs).
 */

const SCHEMA_META = {
  _isSchemaSample: true,
  _schemaSystem: 'dossier-firebase-init',
  _schemaVersion: '1.1'
};

module.exports = {
  collection: 'input_events',
  docId: '_schema',
  description: 'Immutable Tell Dossier raw natural-language capture events and polished memory.',
  sourceTables: ['input_events'],
  buildSampleDocument() {
    const nowIso = new Date().toISOString();
    return {
      id: '_schema',
      owner_user_id: '_schema',
      input_type: 'text',
      raw_content: 'Sample raw natural-language memory capture.',
      polished_content: 'Sample polished natural-language memory capture.',
      capture_time: nowIso,
      event_time_hint: null,
      processing_status: 'PENDING',
      parser_version: '1.0.0',
      created_at: nowIso,
      updated_at: nowIso,
      ...SCHEMA_META
    };
  }
};
