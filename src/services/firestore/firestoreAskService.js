/**
 * Ask Dossier Retrieval Services — Cloud Firestore Implementation
 *
 * Implements exact parity with MySQL askRetrievalServices.js:
 * - Strictly scoped to authenticated owner_user_id
 * - Supports contact details, commitments, relationships/introducers,
 *   organizations, topics, and associative multi-token keyword scoring
 */

const { listAllContacts, listCommitments } = require('./firestoreService');
const { formatContactName } = require('../../../lib/sharedHelpers');

function includesIgnoreCase(haystack, needle) {
  if (!haystack || !needle) return false;
  return String(haystack).toLowerCase().includes(String(needle).toLowerCase());
}

async function resolveContacts(userId, options = {}) {
  if (Array.isArray(options?.preloadedContacts)) {
    return options.preloadedContacts;
  }
  return listAllContacts(userId);
}

async function retrieveContactDetailsFirestore(userId, askIntent, rawQuery = '', options = {}) {
  const entityClues = askIntent.entity_clues || [];
  if (entityClues.length === 0) return null;

  const contacts = await resolveContacts(userId, options);
  const matched = contacts.filter((c) =>
    entityClues.some((clue) =>
      includesIgnoreCase(c.first_name, clue) ||
      includesIgnoreCase(c.last_name, clue) ||
      includesIgnoreCase(c.nickname, clue)
    )
  );

  if (matched.length === 0) {
    return {
      answer: `No contact found matching "${entityClues.join(', ')}".`,
      primary_contact: null,
      alternatives: [],
      reason: `Searched owner contacts for name clue(s): ${entityClues.join(', ')}.`,
      requires_clarification: false,
      clarification_choices: []
    };
  }

  if (matched.length > 1) {
    const choices = matched.map((m) => ({
      id: m.id,
      name: `${m.first_name || ''} ${m.last_name || ''}`.trim(),
      company: m.company_name || 'No company listed',
      phone: m.mobile_phone || m.primary_phone || 'No phone recorded'
    }));

    return {
      answer: `Found ${matched.length} contacts matching "${entityClues[0]}": ${choices.map((c) => `${c.name} (${c.company})`).join(' and ')}. Please clarify which person you are looking for.`,
      primary_contact: matched[0],
      alternatives: matched.slice(1),
      reason: `Multiple contacts (${matched.length}) matched name criteria. Returning clarification options.`,
      requires_clarification: true,
      clarification_choices: choices
    };
  }

  const contact = matched[0];
  const fullName = `${contact.first_name || ''} ${contact.last_name || ''}`.trim();
  const phone = contact.mobile_phone || contact.primary_phone || 'No phone recorded';
  const email = contact.primary_email || 'No email recorded';

  const answer = askIntent.requested_fact === 'email'
    ? `${fullName}'s email address is: ${email}.`
    : `${fullName}'s phone number is: ${phone}.`;

  return {
    answer,
    primary_contact: contact,
    alternatives: [],
    reason: `Retrieved contact details for ${fullName} from owner database.`,
    requires_clarification: false,
    clarification_choices: []
  };
}

async function retrieveCommitmentsFirestore(userId, askIntent) {
  const topicFilter = askIntent.commitment_filters?.topic;
  const statusFilter = askIntent.commitment_filters?.status || 'OPEN';

  const allCommitments = (await listCommitments(userId, {
    status: statusFilter !== 'ALL' ? statusFilter : null
  })).filter((cm) => cm.contact_id !== null && cm.contact_id !== undefined);

  let rows = allCommitments;
  if (topicFilter === 'pricing') {
    rows = rows.filter((cm) =>
      ['pricing', 'quote', 'proposal'].some((kw) =>
        includesIgnoreCase(cm.title, kw) || includesIgnoreCase(cm.details, kw)
      )
    );
  } else if (askIntent.topic_clues && askIntent.topic_clues.length > 0) {
    rows = rows.filter((cm) =>
      askIntent.topic_clues.some((t) =>
        includesIgnoreCase(cm.title, t) || includesIgnoreCase(cm.details, t)
      )
    );
  }

  rows = rows.slice(0, 10);

  if (rows.length === 0) {
    const generalRows = (statusFilter === 'OPEN'
      ? allCommitments
      : (await listCommitments(userId, { status: 'OPEN' })).filter((cm) => cm.contact_id !== null && cm.contact_id !== undefined)
    ).slice(0, 5);
    if (generalRows.length > 0) {
      const names = Array.from(new Set(generalRows.map((r) => formatContactName(r)).filter(Boolean)));
      return {
        answer: `You currently have open follow-ups with: ${names.join(', ')}.`,
        primary_contact: { id: generalRows[0].contact_id, first_name: generalRows[0].first_name, last_name: generalRows[0].last_name },
        commitments: generalRows,
        alternatives: [],
        reason: `Found ${generalRows.length} open commitment(s) in database.`,
        requires_clarification: false,
        clarification_choices: []
      };
    }

    return {
      answer: 'You have no pending commitments or follow-ups matching this query.',
      primary_contact: null,
      commitments: [],
      alternatives: [],
      reason: 'No matching commitments found for authenticated owner.',
      requires_clarification: false,
      clarification_choices: []
    };
  }

  const primary = rows[0];
  const primaryName = formatContactName(primary) || 'Contact';
  const answer = `${primaryName} (${primary.company_name || 'Contact'}) has an open item: "${primary.title}"${primary.due_time && !isNaN(new Date(primary.due_time).getTime()) ? ` due on ${new Date(primary.due_time).toLocaleDateString()}` : ''}.`;

  return {
    answer,
    primary_contact: { id: primary.contact_id, first_name: primary.first_name, last_name: primary.last_name },
    commitments: rows,
    alternatives: rows.slice(1).map((r) => ({ id: r.contact_id, name: formatContactName(r) || 'Contact', title: r.title })),
    reason: `Matched commitment record for ${primaryName} (${primary.type || 'follow_up'}).`,
    requires_clarification: false,
    clarification_choices: []
  };
}

async function retrieveRelationshipsFirestore(userId, askIntent, rawQuery = '', options = {}) {
  const relClues = askIntent.relationship_clues || [];
  const orgClues = askIntent.organization_clues || [];
  const entityClues = askIntent.entity_clues || [];
  const topicClues = askIntent.topic_clues || [];

  const contacts = await resolveContacts(userId, options);
  const matched = contacts
    .filter((c) => {
      if (entityClues.length > 0 && !relClues.some((r) => entityClues.includes(r))) {
        if (!includesIgnoreCase(c.first_name, entityClues[0]) && !includesIgnoreCase(c.last_name, entityClues[0])) {
          return false;
        }
      }
      if (relClues.length > 0 && !includesIgnoreCase(c.introduced_by_name, relClues[0])) {
        return false;
      }
      if (orgClues.length > 0) {
        const orgHit = includesIgnoreCase(c.company_name, orgClues[0]) ||
          includesIgnoreCase(c.how_we_met_notes, orgClues[0]) ||
          includesIgnoreCase(c.met_place, orgClues[0]);
        if (!orgHit) return false;
      }
      if (topicClues.length > 0) {
        const topicHit = includesIgnoreCase(c.interests, topicClues[0]) ||
          includesIgnoreCase(c.personal_notes, topicClues[0]) ||
          includesIgnoreCase(c.how_we_met_notes, topicClues[0]);
        if (!topicHit) return false;
      }
      return true;
    })
    .sort((a, b) => Number(b.id || 0) - Number(a.id || 0));

  if (matched.length === 0) {
    return {
      answer: `No contacts found matching relationship query for ${[...relClues, ...orgClues, ...entityClues].join(', ')}.`,
      primary_contact: null,
      alternatives: [],
      reason: 'No contact records found with specified introducer/organization criteria.',
      requires_clarification: false,
      clarification_choices: []
    };
  }

  const primary = matched[0];
  const primaryName = `${primary.first_name || ''} ${primary.last_name || ''}`.trim();
  const intro = primary.introduced_by_name || 'No introducer recorded';
  const interestNote = (topicClues.length > 0 && primary.interests) ? ` [Interests: ${primary.interests}]` : '';
  const titleOrg = `${primary.job_title ? primary.job_title + ' ' : ''}at ${primary.company_name || 'their organization'}`.trim();

  const answer = relClues.length > 0
    ? `${relClues[0]} introduced you to ${primaryName} (${titleOrg}${interestNote}).`
    : `${primaryName} was introduced to you by: ${intro}${interestNote}.`;

  return {
    answer,
    primary_contact: primary,
    alternatives: matched.slice(1),
    reason: `Retrieved introducer information from contact record (${primaryName}).`,
    requires_clarification: false,
    clarification_choices: []
  };
}

async function retrieveOrganizationContextFirestore(userId, askIntent, rawQuery = '', options = {}) {
  const orgClues = askIntent.organization_clues || [];
  if (orgClues.length === 0) return null;

  const targetOrg = orgClues[0];
  const contacts = await resolveContacts(userId, options);
  const matched = contacts
    .filter((c) =>
      includesIgnoreCase(c.company_name, targetOrg) ||
      includesIgnoreCase(c.met_place, targetOrg) ||
      includesIgnoreCase(c.how_we_met_notes, targetOrg) ||
      includesIgnoreCase(c.met_context, targetOrg)
    )
    .sort((a, b) => Number(b.id || 0) - Number(a.id || 0));

  if (matched.length === 0) {
    return {
      answer: `No contacts found associated with "${targetOrg}".`,
      primary_contact: null,
      alternatives: [],
      reason: `Searched company and meeting context for "${targetOrg}".`,
      requires_clarification: false,
      clarification_choices: []
    };
  }

  const names = matched.map((m) => formatContactName(m)).filter(Boolean).join(', ');
  return {
    answer: `Contacts associated with ${targetOrg.toUpperCase()}: ${names}.`,
    primary_contact: matched[0],
    alternatives: matched.slice(1),
    reason: `Matched ${matched.length} contact(s) with organization/meeting context matching '${targetOrg}'.`,
    requires_clarification: false,
    clarification_choices: []
  };
}

async function retrieveTopicContextFirestore(userId, askIntent, rawQuery = '', options = {}) {
  const topics = askIntent.topic_clues || [];
  const relClues = askIntent.relationship_clues || [];
  const entityClues = askIntent.entity_clues || [];
  if (topics.length === 0 && entityClues.length === 0) return null;

  const topic = topics[0] || '';
  const contacts = await resolveContacts(userId, options);

  const matched = contacts
    .map((c) => {
      if (topic) {
        const hit = includesIgnoreCase(c.interests, topic) ||
          includesIgnoreCase(c.personal_notes, topic) ||
          includesIgnoreCase(c.how_we_met_notes, topic) ||
          includesIgnoreCase(c.met_context, topic);
        if (!hit) return null;
      }
      if (relClues.length > 0 && !includesIgnoreCase(c.introduced_by_name, relClues[0])) return null;
      if (entityClues.length > 0 && !relClues.includes(entityClues[0])) {
        if (!includesIgnoreCase(c.first_name, entityClues[0]) && !includesIgnoreCase(c.last_name, entityClues[0])) return null;
      }
      const relevance = (includesIgnoreCase(c.interests, topic) || includesIgnoreCase(c.personal_notes, topic)) ? 2 : 1;
      return { contact: c, relevance };
    })
    .filter(Boolean)
    .sort((a, b) => (b.relevance - a.relevance) || (Number(b.contact.id || 0) - Number(a.contact.id || 0)))
    .slice(0, 10)
    .map((x) => x.contact);

  if (matched.length === 0) {
    return {
      answer: `No contacts found associated with topic "${topic}".`,
      primary_contact: null,
      alternatives: [],
      reason: `Searched personal notes, interests, and background for '${topic}'.`,
      requires_clarification: false,
      clarification_choices: []
    };
  }

  const primary = matched[0];
  const primaryName = `${primary.first_name || ''} ${primary.last_name || ''}`.trim();
  const notes = primary.personal_notes || primary.interests || primary.how_we_met_notes || 'Topic match in notes';

  return {
    answer: `${primaryName}: ${primary.job_title || ''} at ${primary.company_name || 'their company'}. Notes: ${notes}`,
    primary_contact: primary,
    alternatives: matched.slice(1),
    reason: `Matched topic "${topic}" for ${primaryName}.`,
    requires_clarification: false,
    clarification_choices: []
  };
}

async function retrieveGeneralSearchFirestore(userId, askIntent, rawQuery, options = {}) {
  const q = rawQuery.trim();
  const contacts = await resolveContacts(userId, options);

  const buildHaystack = (c) => [
    c.first_name, c.middle_name, c.last_name, c.nickname, c.company_name, c.job_title,
    c.primary_email, c.primary_phone, c.mobile_phone, c.introduced_by_name, c.met_context,
    c.met_place, c.how_we_met_notes, c.interests, c.personal_notes
  ].filter(Boolean).join(' ').toLowerCase();

  let matchedRows = contacts.filter((c) => buildHaystack(c).includes(q.toLowerCase())).slice(0, 5);
  let isAssociativeMatch = false;
  let matchedTokens = [];

  if (matchedRows.length === 0) {
    const stopWords = new Set([
      'who', 'what', 'where', 'when', 'why', 'how', 'is', 'was', 'are', 'were', 'the', 'a', 'an',
      'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she', 'they', 'it', 'to', 'from',
      'at', 'in', 'on', 'with', 'by', 'about', 'coming', 'came', 'back', 'met', 'meet', 'did',
      'do', 'does', 'tell', 'show', 'find', 'give', 'any', 'some', 'that', 'this', 'there',
      'contact', 'person', 'fellow', 'guy'
    ]);

    const rawTokens = q.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/);
    const significantTokens = Array.from(new Set(rawTokens.filter((t) => t.length >= 3 && !stopWords.has(t))));

    if (significantTokens.length > 0) {
      const scored = contacts
        .map((c) => {
          const hay = buildHaystack(c);
          const score = significantTokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
          return { contact: c, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => (b.score - a.score) || (Number(b.contact.id || 0) - Number(a.contact.id || 0)))
        .slice(0, 5);

      if (scored.length > 0) {
        matchedRows = scored.map((s) => s.contact);
        isAssociativeMatch = true;
        matchedTokens = significantTokens;
      }
    }
  }

  if (matchedRows.length === 0) {
    return {
      answer: `No contacts or commitments found matching "${q}".`,
      primary_contact: null,
      commitments: [],
      alternatives: [],
      reason: 'Search completed across contacts, commitments, and interactions for owner user.',
      requires_clarification: false,
      clarification_choices: []
    };
  }

  const primary = matchedRows[0];
  const primaryName = `${primary.first_name || ''} ${primary.last_name || ''}`.trim();
  const roleCompany = [primary.job_title, primary.company_name].filter(Boolean).join(' at ');
  const contextSnippet = primary.met_context || primary.how_we_met_notes || primary.personal_notes || '';

  let answer = '';
  let reason = '';
  if (isAssociativeMatch) {
    const hay = buildHaystack(primary);
    const hits = matchedTokens.filter((t) => hay.includes(t));
    answer = `${primaryName}${roleCompany ? ` (${roleCompany})` : ''} is the contact matching your search.${contextSnippet ? ` Context: ${contextSnippet}` : ''}`;
    reason = `Associative retrieval matched clues [${hits.join(', ')}] across structured role, meeting context, and relationship notes.`;
  } else {
    answer = `Found matching contact: ${primaryName}${roleCompany ? ` (${roleCompany})` : ''}.${contextSnippet ? ` Context: ${contextSnippet}` : ''}`;
    reason = `Lexical and structured database text match for "${q}".`;
  }

  return {
    answer,
    primary_contact: primary,
    commitments: [],
    alternatives: matchedRows.slice(1),
    reason,
    requires_clarification: false,
    clarification_choices: []
  };
}

async function dispatchAskRetrievalFirestore(userId, askIntent, queryText, options = {}) {
  const handlers = {
    CONTACT_DETAIL: retrieveContactDetailsFirestore,
    COMMITMENT_SEARCH: retrieveCommitmentsFirestore,
    RELATIONSHIP_LOOKUP: retrieveRelationshipsFirestore,
    ORGANIZATION_LOOKUP: retrieveOrganizationContextFirestore,
    TOPIC_SEARCH: retrieveTopicContextFirestore,
    GENERAL_PERSON_SEARCH: retrieveGeneralSearchFirestore
  };
  const handler = handlers[askIntent?.intent] || retrieveGeneralSearchFirestore;
  let result = await handler(userId, askIntent, queryText, options);

  const hasResult =
    result &&
    result.answer &&
    (result.primary_contact !== null || (result.commitments && result.commitments.length > 0));

  if (!hasResult && handler !== retrieveGeneralSearchFirestore) {
    const fallbackResult = await retrieveGeneralSearchFirestore(userId, askIntent, queryText, options);
    if (fallbackResult && (fallbackResult.primary_contact || fallbackResult.matched_contacts?.length > 0)) {
      result = fallbackResult;
    }
  }
  return result;
}

module.exports = {
  retrieveContactDetailsFirestore,
  retrieveCommitmentsFirestore,
  retrieveRelationshipsFirestore,
  retrieveOrganizationContextFirestore,
  retrieveTopicContextFirestore,
  retrieveGeneralSearchFirestore,
  dispatchAskRetrievalFirestore
};
