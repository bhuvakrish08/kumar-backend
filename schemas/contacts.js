/**
 * Firestore Schema Definition: contacts (+ interactions, relationships, history subcollections)
 * Canonical runtime contract (ISO-8601 strings, scalar IDs, flat contact details):
 *   - contacts (uses flat primary_phone, mobile_phone, primary_email, work_address* fields)
 *   - contact_sources (denormalized as source_ids & source_names_array & source_names)
 *   - interactions (subcollection: contacts/{contactId}/interactions)
 *   - relationships (subcollection: contacts/{contactId}/relationships)
 *   - contact_history (subcollection: contacts/{contactId}/history)
 * Legacy note: contact_phones, contact_emails, and contact_addresses subcollections are retained
 * only for historical MySQL migration cleanup on delete/reset; active runtime reads/writes flat fields.
 */

const SCHEMA_META = {
  _isSchemaSample: true,
  _schemaSystem: 'dossier-firebase-init',
  _schemaVersion: '1.1'
};

module.exports = {
  collection: 'contacts',
  docId: '_schema',
  description: 'Core contact dossier with denormalized source tags, search tokens, flat contact details, and 3 subcollections.',
  sourceTables: [
    'contacts',
    'contact_sources'
  ],
  buildSampleDocument() {
    const nowIso = new Date().toISOString();
    return {
      id: '_schema',
      owner_user_id: '_schema',
      created_by: '_schema',
      updated_by: '_schema',
      first_name: 'Sample',
      middle_name: null,
      last_name: 'Contact',
      nickname: 'Sam',
      company_name: 'Sample Ventures',
      job_title: 'Director of Operations',
      primary_email: 'contact@example.com',
      primary_phone: '+15550101234',
      mobile_phone: '+15550101234',
      birthday: null,
      spouse_name: null,
      introduced_by_name: 'Sample Introducer',
      introduced_by_contact_id: null,
      met_context: 'Sample Industry Summit',
      met_place: 'San Francisco, CA',
      met_date: '--10-15',
      how_we_met_notes: 'Sample schema note preserving partial or exact meeting dates.',
      work_address1: '100 Sample Blvd',
      work_address2: 'Suite 200',
      work_city: 'San Francisco',
      work_state: 'CA',
      work_postal_code: '94105',
      work_country: 'USA',
      interests: 'Technology, Startups',
      personal_notes: 'Sample contact schema document.',
      narrative_override: null,
      photo_url: null,

      // Denormalized sources (replaces contact_sources join table)
      source_ids: ['_schema'],
      source_names_array: ['Sample Conference'],
      source_names: 'Sample Conference',
      last_contact: nowIso,
      search_tokens: ['sample', 'contact', 'ventures', 'director', 'san', 'francisco'],

      created_at: nowIso,
      updated_at: nowIso,
      ...SCHEMA_META
    };
  },

  subcollections: [
    {
      name: 'interactions',
      docId: '_schema',
      description: 'Chronological meeting, call, and note records per contact.',
      sourceTables: ['interactions'],
      buildSampleDocument() {
        const nowIso = new Date().toISOString();
        return {
          id: '_schema',
          owner_user_id: '_schema',
          contact_id: '_schema',
          contact_name: 'Sample Contact',
          interaction_type: 'Meeting',
          occurred_at: nowIso,
          raw_time_expression: null,
          subject: 'Sample introductory conversation',
          details: 'Sample interaction schema document.',
          follow_up_date: null,
          follow_up_status: 'none',
          created_by: '_schema',
          updated_by: '_schema',
          created_at: nowIso,
          updated_at: nowIso,
          ...SCHEMA_META
        };
      }
    },
    {
      name: 'relationships',
      docId: '_schema',
      description: 'Named relationship edges between contacts owned by the same user.',
      sourceTables: ['relationships'],
      buildSampleDocument() {
        const nowIso = new Date().toISOString();
        return {
          id: '_schema',
          owner_user_id: '_schema',
          contact_id: '_schema',
          contact_name: 'Sample Contact',
          related_contact_id: null,
          linked_contact_name: null,
          related_name: 'Sample Colleague',
          relationship_type: 'Colleague',
          notes: 'Sample relationship schema document.',
          created_by: '_schema',
          updated_by: '_schema',
          created_at: nowIso,
          updated_at: nowIso,
          ...SCHEMA_META
        };
      }
    },
    {
      name: 'history',
      docId: '_schema',
      description: 'Temporal reconciliation audit log for employment, phone, and email changes.',
      sourceTables: ['contact_history'],
      buildSampleDocument() {
        const nowIso = new Date().toISOString();
        return {
          id: '_schema',
          owner_user_id: '_schema',
          contact_id: '_schema',
          fact_type: 'employment',
          value_payload: { company_name: 'Sample Ventures', job_title: 'Director of Operations' },
          valid_from: nowIso,
          valid_to: null,
          is_current: true,
          confidence_status: 'CONFIRMED',
          temporal_precision: 'exact',
          raw_time_expression: null,
          source_input_event_id: '_schema',
          candidate_fact_id: '_schema',
          created_at: nowIso,
          updated_at: nowIso,
          ...SCHEMA_META
        };
      }
    }
  ]
};
