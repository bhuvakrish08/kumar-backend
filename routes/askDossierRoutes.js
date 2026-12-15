const express = require('express');
const router = express.Router();
const { getPool } = require('../db');
const { requireAuth } = require('../middleware/verifyFirebaseToken');
const { interpretAskQuery } = require('../lib/askInterpreter');
const {
  retrieveContactDetails,
  retrieveCommitments,
  retrieveRelationships,
  retrieveOrganizationContext,
  retrieveTopicContext,
  retrieveGeneralSearch
} = require('../lib/askRetrievalServices');
const { isFirestoreActive } = require('../src/services/dbEngine');
const { listAllContacts, listContacts } = require('../src/services/firestore/firestoreService');
const {
  retrieveContactDetailsFirestore,
  retrieveCommitmentsFirestore,
  retrieveRelationshipsFirestore,
  retrieveOrganizationContextFirestore,
  retrieveTopicContextFirestore,
  retrieveGeneralSearchFirestore
} = require('../src/services/firestore/firestoreAskService');

/**
 * POST /api/v1/ask-dossier
 * Generalized natural language search engine using AskIntent and modular retrieval services.
 */
router.post('/', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { query } = req.body;

    if (!query || typeof query !== 'string' || query.trim() === '') {
      return res.status(400).json({ error: 'query parameter is required' });
    }

    const q = query.trim();
    const useFirestore = isFirestoreActive();

    let contactRows = [];
    let pool = null;

    if (useFirestore) {
      contactRows = await listAllContacts(userId);
    } else {
      pool = getPool();
      const [rows] = await pool.query(
        `SELECT id, first_name, last_name, nickname, company_name
         FROM contacts
         WHERE owner_user_id = ?`,
        [userId]
      );
      contactRows = rows;
    }

    const askIntent = interpretAskQuery(q, contactRows);
    let retrievalResult = null;

    const askOptions = { preloadedContacts: contactRows };
    if (useFirestore) {
      switch (askIntent.intent) {
        case 'CONTACT_DETAIL':
          retrievalResult = await retrieveContactDetailsFirestore(userId, askIntent, q, askOptions);
          break;
        case 'COMMITMENT_SEARCH':
          retrievalResult = await retrieveCommitmentsFirestore(userId, askIntent, q, askOptions);
          break;
        case 'RELATIONSHIP_LOOKUP':
          retrievalResult = await retrieveRelationshipsFirestore(userId, askIntent, q, askOptions);
          break;
        case 'ORGANIZATION_LOOKUP':
          retrievalResult = await retrieveOrganizationContextFirestore(userId, askIntent, q, askOptions);
          break;
        case 'TOPIC_SEARCH':
          retrievalResult = await retrieveTopicContextFirestore(userId, askIntent, q, askOptions);
          break;
        case 'GENERAL_PERSON_SEARCH':
        default:
          retrievalResult = await retrieveGeneralSearchFirestore(userId, askIntent, q, askOptions);
          break;
      }

      if (!retrievalResult || !retrievalResult.answer || (retrievalResult.primary_contact === null && (!retrievalResult.commitments || retrievalResult.commitments.length === 0))) {
        const fallbackResult = await retrieveGeneralSearchFirestore(userId, askIntent, q, askOptions);
        if (fallbackResult && fallbackResult.primary_contact) {
          retrievalResult = fallbackResult;
        }
      }
    } else {
      switch (askIntent.intent) {
        case 'CONTACT_DETAIL':
          retrievalResult = await retrieveContactDetails(pool, userId, askIntent, q);
          break;
        case 'COMMITMENT_SEARCH':
          retrievalResult = await retrieveCommitments(pool, userId, askIntent, q);
          break;
        case 'RELATIONSHIP_LOOKUP':
          retrievalResult = await retrieveRelationships(pool, userId, askIntent, q);
          break;
        case 'ORGANIZATION_LOOKUP':
          retrievalResult = await retrieveOrganizationContext(pool, userId, askIntent, q);
          break;
        case 'TOPIC_SEARCH':
          retrievalResult = await retrieveTopicContext(pool, userId, askIntent, q);
          break;
        case 'GENERAL_PERSON_SEARCH':
        default:
          retrievalResult = await retrieveGeneralSearch(pool, userId, askIntent, q);
          break;
      }

      if (!retrievalResult || !retrievalResult.answer || (retrievalResult.primary_contact === null && (!retrievalResult.commitments || retrievalResult.commitments.length === 0))) {
        const fallbackResult = await retrieveGeneralSearch(pool, userId, askIntent, q);
        if (fallbackResult && fallbackResult.primary_contact) {
          retrievalResult = fallbackResult;
        }
      }
    }

    const finalResult = retrievalResult || {
      answer: `No contacts or commitments found matching "${q}".`,
      primary_contact: null,
      commitments: [],
      alternatives: [],
      reason: 'No matching records found across owner contacts or commitments.',
      requires_clarification: false,
      clarification_choices: []
    };

    return res.json({
      query: q,
      answer: finalResult.answer,
      primary_contact: finalResult.primary_contact,
      commitments: finalResult.commitments || [],
      reason: finalResult.reason,
      alternatives: finalResult.alternatives || [],
      requires_clarification: Boolean(finalResult.requires_clarification),
      clarification_choices: finalResult.clarification_choices || [],
      interpretation: askIntent
    });
  } catch (err) {
    console.error('Error executing Ask Dossier query:', err);
    return res.status(500).json({ error: 'Failed to answer Dossier query' });
  }
});

module.exports = router;
