/**
 * Firestore Schema Definition: commitments
 * Canonical runtime contract (ISO-8601 strings, scalar IDs, top-level & nested contact snapshot).
 */

const SCHEMA_META = {
  _isSchemaSample: true,
  _schemaSystem: 'dossier-firebase-init',
  _schemaVersion: '1.1'
};

module.exports = {
  collection: 'commitments',
  docId: '_schema',
  description: 'Follow-ups, reminders, and deliverable tasks scoped by owner with denormalized contact snapshot.',
  sourceTables: ['commitments'],
  buildSampleDocument() {
    const nowIso = new Date().toISOString();
    const nextWeekIso = new Date(Date.now() + 7 * 86400000).toISOString();
    return {
      id: '_schema',
      owner_user_id: '_schema',
      contact_id: '_schema',
      interaction_id: '_schema',
      source_input_event_id: '_schema',
      type: 'follow_up',
      title: 'Sample follow-up call',
      details: 'Sample commitment schema document.',
      due_time: nextWeekIso,
      status: 'OPEN',
      completion_time: null,
      first_name: 'Sample',
      last_name: 'Contact',
      company_name: 'Sample Ventures',
      contact_snapshot: {
        first_name: 'Sample',
        last_name: 'Contact',
        company_name: 'Sample Ventures',
        primary_phone: '+15550101234',
        primary_email: 'contact@example.com'
      },
      created_at: nowIso,
      updated_at: nowIso,
      ...SCHEMA_META
    };
  }
};
