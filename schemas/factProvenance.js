/**
 * Firestore Schema Definition: fact_provenance
 * Canonical runtime contract (ISO-8601 strings, scalar IDs).
 */

const SCHEMA_META = {
  _isSchemaSample: true,
  _schemaSystem: 'dossier-firebase-init',
  _schemaVersion: '1.1'
};

module.exports = {
  collection: 'fact_provenance',
  docId: '_schema',
  description: 'Immutable audit trail linking confirmed contacts and interactions to source input events.',
  sourceTables: ['fact_provenance'],
  buildSampleDocument() {
    const nowIso = new Date().toISOString();
    return {
      id: '_schema',
      owner_user_id: '_schema',
      input_event_id: '_schema',
      candidate_fact_id: '_schema',
      target_type: 'contact',
      target_id: '_schema',
      target_reference: 'contacts:_schema',
      fact_type: 'person_contact',
      source_excerpt: 'Sample provenance source excerpt.',
      confirmation_time: nowIso,
      created_at: nowIso,
      ...SCHEMA_META
    };
  }
};
