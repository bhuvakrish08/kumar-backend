/**
 * Firestore Schema Definition: candidate_facts
 * Canonical runtime contract (ISO-8601 strings, scalar IDs).
 */

const SCHEMA_META = {
  _isSchemaSample: true,
  _schemaSystem: 'dossier-firebase-init',
  _schemaVersion: '1.1'
};

module.exports = {
  collection: 'candidate_facts',
  docId: '_schema',
  description: 'Pre-commit structured extraction facts awaiting user confirmation or identity resolution.',
  sourceTables: ['candidate_facts'],
  buildSampleDocument() {
    const nowIso = new Date().toISOString();
    return {
      id: '_schema',
      owner_user_id: '_schema',
      input_event_id: '_schema',
      candidate_type: 'tell_dossier_extraction',
      structured_payload: {
        person: { name: 'Sample Contact', organization: 'Sample Ventures' },
        interaction: { type: 'Meeting', details: 'Sample extraction payload' },
        commitments: []
      },
      confidence: 0.95,
      status: 'PENDING',
      conflict_state: 'NONE',
      created_at: nowIso,
      updated_at: nowIso,
      ...SCHEMA_META
    };
  }
};
