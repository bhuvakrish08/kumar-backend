/**
 * Cloud Firestore Tell Dossier, Provenance, Temporal History & Demo Reset Service
 *
 * Implements atomic Firestore transactions for:
 * - Two-phase Tell Dossier (input_events + candidate_facts -> transactional commit)
 * - Temporal reconciliation transitions inside contacts/{id}/history subcollection
 * - Immutable fact_provenance tracking
 * - Strict Demo Account dataset reset (is_demo_account = true)
 */

const { admin, getDb } = require('../../../config/firebase');
const {
  serializeDoc,
  isSchemaSampleDoc,
  normalizeOwnerId,
  nextCounterId,
  readCounterState,
  allocateOneCounterId,
  allocateFromCounterState,
  writeCounterState,
  dedupeSourceNames,
  buildAlignedSourceFields,
  buildContactSearchTokens,
  deleteQueryInBatches,
  resolveSourceDocsForUser
} = require('./firestoreService');
const { analyzeTemporalTransitions } = require('../../../lib/temporalReconciliation');

function parseIsoOrNull(val) {
  if (!val) return null;
  if (typeof val.toDate === 'function') return val.toDate().toISOString();
  const d = val instanceof Date ? val : new Date(String(val).trim());
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function safeJsonParse(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return { raw: String(raw) };
  }
}

async function createInputEvent(userId, { raw_content, event_time_hint = null, parser_version = '1.0.0' }) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const eventId = await nextCounterId(db, 'input_events');
  const now = new Date().toISOString();

  const payload = {
    id: eventId,
    owner_user_id: uid,
    input_type: 'text',
    raw_content: raw_content.trim(),
    polished_content: null,
    capture_time: now,
    event_time_hint: event_time_hint || null,
    processing_status: 'PROCESSING',
    parser_version,
    created_at: now,
    updated_at: now
  };

  await db.collection('input_events').doc(String(eventId)).set(payload);
  return payload;
}

async function createCandidateFactAndCompleteAnalysis(userId, inputEventId, { extraction, confidenceScore, conflictState }) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const candId = await nextCounterId(db, 'candidate_facts');
  const now = new Date().toISOString();

  const factDoc = {
    id: candId,
    owner_user_id: uid,
    input_event_id: inputEventId,
    candidate_type: 'tell_dossier_extraction',
    structured_payload: extraction,
    confidence: confidenceScore,
    status: 'PENDING',
    conflict_state: conflictState,
    created_at: now,
    updated_at: now
  };

  const batch = db.batch();
  batch.set(db.collection('candidate_facts').doc(String(candId)), factDoc);
  batch.update(db.collection('input_events').doc(String(inputEventId)), {
    processing_status: 'ANALYZED',
    polished_content: extraction.polishedMemory || null,
    updated_at: now
  });
  await batch.commit();

  return candId;
}

async function getContactForUser(userId, contactId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const snap = await db.collection('contacts').doc(String(contactId)).get();
  if (!snap.exists || String(snap.data().owner_user_id) !== uid) return null;
  return serializeDoc(snap);
}

/**
 * Step 2 Atomic Commit in Cloud Firestore
 * Strictly obeys Firestore rule: ALL reads within runTransaction MUST occur before any writes.
 */
async function commitTellDossierFirestore(userId, {
  input_event_id,
  candidate_fact_id,
  identity_decision,
  target_person_option,
  target_contact_id,
  accepted_items,
  polished_memory
}) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);

  const getVal = (v) => {
    if (!v) return null;
    if (typeof v === 'string') return v.trim();
    if (typeof v === 'object' && v.value !== undefined) return typeof v.value === 'string' ? v.value.trim() : v.value;
    return String(v).trim();
  };

  return db.runTransaction(async (tx) => {
    // 1. Read Input Event & check ownership + idempotency
    const eventRef = db.collection('input_events').doc(String(input_event_id));
    const eventSnap = await tx.get(eventRef);
    if (!eventSnap.exists || String(eventSnap.data().owner_user_id) !== uid) {
      const err = new Error('Input event not found or unauthorized');
      err.statusCode = 404;
      throw err;
    }
    const inputEvent = eventSnap.data();

    if (inputEvent.processing_status === 'COMMITTED') {
      const provQ = db
        .collection('fact_provenance')
        .where('input_event_id', '==', inputEvent.id || input_event_id)
        .where('owner_user_id', '==', uid)
        .where('target_type', '==', 'contact')
        .limit(1);
      const provSnap = await tx.get(provQ);
      const existingContactId = !provSnap.empty ? provSnap.docs[0].data().target_id : (target_contact_id || null);
      return {
        success: true,
        is_idempotent: true,
        message: 'Input event has already been safely committed',
        contact_id: existingContactId
      };
    }

    // 2. Read Candidate Fact & verify event + user scope
    let candidateFact = null;
    let candRef = null;
    if (candidate_fact_id) {
      candRef = db.collection('candidate_facts').doc(String(candidate_fact_id));
      const cSnap = await tx.get(candRef);
      if (!cSnap.exists || String(cSnap.data().owner_user_id) !== uid || String(cSnap.data().input_event_id) !== String(input_event_id)) {
        const err = new Error('Candidate fact does not match input event or belongs to another user');
        err.statusCode = 403;
        throw err;
      }
      candidateFact = cSnap.data();
    } else {
      const cQuery = db
        .collection('candidate_facts')
        .where('input_event_id', '==', inputEvent.id || input_event_id)
        .where('owner_user_id', '==', uid)
        .limit(1);
      const cSnap = await tx.get(cQuery);
      if (!cSnap.empty) {
        candidateFact = cSnap.docs[0].data();
        candRef = cSnap.docs[0].ref;
      }
    }

    // 3. Enforce Server-Side Identity Conflict Guardrail
    const trustedConflictState = candidateFact ? candidateFact.conflict_state : 'NONE';
    const effectiveDecision = identity_decision || trustedConflictState;
    if (['AMBIGUOUS', 'CONFLICT'].includes(trustedConflictState) || ['AMBIGUOUS', 'CONFLICT'].includes(effectiveDecision)) {
      const hasValidResolution =
        (target_person_option === 'new' || target_person_option === 'new_person') ||
        (target_person_option === 'existing' && Boolean(target_contact_id));
      if (!hasValidResolution) {
        const err = new Error('Ambiguous or conflicting identity requires explicit user selection of an authorized existing contact or New Person');
        err.statusCode = 400;
        throw err;
      }
    }

    // 4. Read Target Contact if existing
    let existingContactObj = null;
    let targetContactRef = null;
    if (target_person_option === 'existing') {
      if (!target_contact_id) {
        const err = new Error('target_contact_id is required when target_person_option is existing');
        err.statusCode = 400;
        throw err;
      }
      targetContactRef = db.collection('contacts').doc(String(target_contact_id));
      const tcSnap = await tx.get(targetContactRef);
      if (!tcSnap.exists || String(tcSnap.data().owner_user_id) !== uid) {
        const err = new Error('Target contact not found or unauthorized');
        err.statusCode = 403;
        throw err;
      }
      existingContactObj = tcSnap.data();
    }

    // Read existing current history records (if updating existing contact) BEFORE writing
    let existingHistorySnaps = null;
    if (existingContactObj) {
      const hQuery = targetContactRef.collection('history').where('is_current', '==', true);
      existingHistorySnaps = await tx.get(hQuery);
    }

    // Read Sources BEFORE writing (deduplicated case-insensitively)
    const rawRequestedSources = Array.isArray(accepted_items?.sources)
      ? accepted_items.sources.map(getVal).filter(Boolean)
      : [];
    const requestedSources = dedupeSourceNames(rawRequestedSources);
    const resolvedSources = await resolveSourceDocsForUser(db, uid, requestedSources, tx);

    // Prepare extracted fields before counter allocation
    const nameStr = getVal(accepted_items?.contact_info?.name) || null;
    let firstName = null;
    let middleName = null;
    let lastName = null;

    if (nameStr) {
      const nameParts = nameStr.split(/\s+/);
      firstName = nameParts[0] || null;
      lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : null;
      if (nameParts.length > 2) {
        middleName = nameParts.slice(1, -1).join(' ');
        lastName = nameParts[nameParts.length - 1];
      }
    } else if (target_person_option !== 'existing') {
      firstName = 'Unknown';
      lastName = '';
    }

    const phone = getVal(accepted_items?.contact_info?.phone);
    const email = getVal(accepted_items?.contact_info?.email);
    const title = getVal(accepted_items?.contact_info?.title) || getVal(accepted_items?.organization?.job_title);
    const company = getVal(accepted_items?.organization?.company_name);
    const metDate = getVal(accepted_items?.how_we_met?.met_date);
    const metContext = getVal(accepted_items?.how_we_met?.met_context);
    const introducer = getVal(accepted_items?.how_we_met?.introduced_by_name);
    const howWeMetNotes = getVal(accepted_items?.how_we_met?.how_we_met_notes);
    const resolvedMemory = (typeof polished_memory === 'string' && polished_memory.trim())
      ? polished_memory.trim()
      : (inputEvent.polished_content || inputEvent.raw_content);
    const personalNotes = getVal(accepted_items?.notes) || resolvedMemory;

    const temporalAnalysis = analyzeTemporalTransitions(
      inputEvent.raw_content,
      { name: nameStr, phone, email, organization: company },
      existingContactObj
    );
    const transitions = (accepted_items?.temporal_transitions && Array.isArray(accepted_items.temporal_transitions))
      ? accepted_items.temporal_transitions
      : temporalAnalysis.historyTransitions;

    const resolvedMemoryText = resolvedMemory;
    const interDetails = getVal(accepted_items?.interaction?.details) || resolvedMemoryText || inputEvent.raw_content;
    const commitmentsInput = (accepted_items?.commitments && Array.isArray(accepted_items.commitments))
      ? accepted_items.commitments.filter((c) => c && c.title)
      : [];
    const newSourcesNeeded = resolvedSources.filter((s) => s.isNew).length;

    // Single read of system/counters BEFORE any writes (strict read-before-write compliance)
    const counterState = await readCounterState(db, tx);

    const finalContactId = existingContactObj
      ? (existingContactObj.id || target_contact_id)
      : allocateOneCounterId(counterState, 'contacts');
    const createdInteractionId = interDetails ? allocateOneCounterId(counterState, 'interactions') : null;
    const commitmentIds = allocateFromCounterState(counterState, 'commitments', commitmentsInput.length);
    const historyIds = allocateFromCounterState(counterState, 'contact_history', transitions.length);
    const [provId1, provId2] = allocateFromCounterState(counterState, 'fact_provenance', 2);
    const allocatedNewSourceIds = allocateFromCounterState(counterState, 'sources', newSourcesNeeded);

    let newSrcIdx = 0;
    const newSourceAllocations = resolvedSources.map((sItem) => (
      sItem.isNew ? { ...sItem, newId: allocatedNewSourceIds[newSrcIdx++] } : sItem
    ));

    // ==================== BEGIN TRANSACTIONAL WRITES ====================
    writeCounterState(tx, counterState);

    const now = new Date().toISOString();
    const contactDocRef = db.collection('contacts').doc(String(finalContactId));

    // Merge & align source tags
    const existingIds = existingContactObj && Array.isArray(existingContactObj.source_ids)
      ? existingContactObj.source_ids.map(String)
      : [];
    const existingNames = existingContactObj && Array.isArray(existingContactObj.source_names_array)
      ? existingContactObj.source_names_array
      : [];
    const sourcePairs = existingIds.map((idVal, i) => ({
      id: idVal,
      name: existingNames[i] || idVal
    }));
    const existingIdSet = new Set(existingIds);

    for (const sItem of newSourceAllocations) {
      if (sItem.isNew) {
        tx.set(db.collection('sources').doc(String(sItem.newId)), {
          id: sItem.newId,
          name: sItem.name,
          name_lower: sItem.name_lower,
          owner_user_id: uid,
          created_by: uid,
          contact_count: 1,
          created_at: now,
          updated_at: now
        });
        sourcePairs.push({ id: String(sItem.newId), name: sItem.name });
        existingIdSet.add(String(sItem.newId));
      } else {
        const sIdStr = String(sItem.ref.id);
        if (!existingIdSet.has(sIdStr)) {
          existingIdSet.add(sIdStr);
          sourcePairs.push({ id: sIdStr, name: sItem.data.name });
          tx.update(sItem.ref, { contact_count: admin.firestore.FieldValue.increment(1) });
        }
      }
    }

    const { sourceIds: finalSourceIds, sourceNamesArray: sortedSourceNames, sourceNamesCsv } = buildAlignedSourceFields(sourcePairs);

    // Precompute interaction date so last_contact writes once atomically inside contactDocRef
    const rawDateVal = getVal(accepted_items?.interaction?.date);
    const isFullIsoDate = rawDateVal && typeof rawDateVal === 'string' && /^\d{4}-\d{2}-\d{2}/.test(rawDateVal.trim());
    const interDate = isFullIsoDate ? parseIsoOrNull(rawDateVal) : null;
    const prevLastContact = existingContactObj ? (existingContactObj.last_contact || null) : null;
    let nextLastContact = prevLastContact;
    if (interDate && (!prevLastContact || new Date(interDate) > new Date(prevLastContact))) {
      nextLastContact = interDate;
    }

    let finalFirstName = firstName;
    let finalLastName = lastName;
    let finalCompany = company;

    if (existingContactObj) {
      const mergedNotes = (!existingContactObj.personal_notes || existingContactObj.personal_notes === '')
        ? personalNotes
        : (personalNotes ? `${existingContactObj.personal_notes}\n${personalNotes}` : existingContactObj.personal_notes);

      finalFirstName = firstName || existingContactObj.first_name;
      finalLastName = lastName !== null && lastName !== undefined ? lastName : (existingContactObj.last_name ?? null);
      finalCompany = company || existingContactObj.company_name;

      const updatedContact = {
        ...existingContactObj,
        first_name: finalFirstName || '',
        middle_name: middleName || existingContactObj.middle_name || null,
        last_name: finalLastName ?? null,
        job_title: title || existingContactObj.job_title || null,
        company_name: finalCompany || null,
        primary_phone: phone || existingContactObj.primary_phone || null,
        primary_email: email || existingContactObj.primary_email || null,
        met_date: metDate || existingContactObj.met_date || null,
        met_context: metContext || existingContactObj.met_context || null,
        introduced_by_name: introducer || existingContactObj.introduced_by_name || null,
        how_we_met_notes: howWeMetNotes || existingContactObj.how_we_met_notes || null,
        personal_notes: mergedNotes || null,
        source_ids: finalSourceIds,
        source_names_array: sortedSourceNames,
        source_names: sourceNamesCsv,
        last_contact: nextLastContact,
        updated_by: uid,
        updated_at: now
      };
      updatedContact.search_tokens = buildContactSearchTokens(updatedContact);
      tx.set(contactDocRef, updatedContact);
    } else {
      const newContact = {
        id: finalContactId,
        owner_user_id: uid,
        created_by: uid,
        updated_by: uid,
        first_name: firstName || '',
        middle_name: middleName,
        last_name: lastName ?? null,
        nickname: null,
        job_title: title || null,
        company_name: company || null,
        primary_phone: phone || null,
        mobile_phone: null,
        primary_email: email || null,
        birthday: null,
        spouse_name: null,
        met_date: metDate || null,
        met_context: metContext || null,
        met_place: null,
        introduced_by_name: introducer || null,
        introduced_by_contact_id: null,
        how_we_met_notes: howWeMetNotes || null,
        personal_notes: personalNotes || null,
        interests: null,
        narrative_override: null,
        photo_url: null,
        source_ids: finalSourceIds,
        source_names_array: sortedSourceNames,
        source_names: sourceNamesCsv,
        last_contact: nextLastContact,
        created_at: now,
        updated_at: now
      };
      newContact.search_tokens = buildContactSearchTokens(newContact);
      tx.set(contactDocRef, newContact);
    }

    // Write Temporal History transitions
    const candFactId = candidateFact ? candidateFact.id : (candidate_fact_id || null);
    if (transitions.length > 0) {
      const typesBecomingCurrent = new Set(transitions.filter((t) => t.is_current).map((t) => t.fact_type));
      if (existingHistorySnaps && typesBecomingCurrent.size > 0) {
        existingHistorySnaps.forEach((hDoc) => {
          if (typesBecomingCurrent.has(hDoc.data().fact_type)) {
            tx.update(hDoc.ref, { is_current: false, valid_to: now, confidence_status: 'HISTORICAL', updated_at: now });
          }
        });
      }

      transitions.forEach((trans, idx) => {
        const hId = historyIds[idx];
        const validFrom = parseIsoOrNull(trans.effective_time || trans.valid_from);
        const validTo = parseIsoOrNull(trans.valid_to);
        const valPayload = safeJsonParse(trans.value_payload);

        tx.set(contactDocRef.collection('history').doc(String(hId)), {
          id: hId,
          owner_user_id: uid,
          contact_id: finalContactId,
          fact_type: trans.fact_type,
          value_payload: valPayload,
          valid_from: validFrom,
          valid_to: validTo,
          is_current: Boolean(trans.is_current),
          confidence_status: trans.confidence_status || 'CONFIRMED',
          temporal_precision: trans.temporal_precision || 'unknown',
          raw_time_expression: trans.raw_time_expression || null,
          source_input_event_id: inputEvent.id || input_event_id,
          candidate_fact_id: trans.candidate_fact_id || candFactId || null,
          created_at: now,
          updated_at: now
        });
      });
    }

    // Write Interaction
    if (createdInteractionId) {
      const interType = getVal(accepted_items?.interaction?.type) || 'Meeting';
      const rawTimeExpr = getVal(accepted_items?.interaction?.date?.raw_expression)
        || getVal(accepted_items?.interaction?.raw_date_expression)
        || (rawDateVal && !isFullIsoDate && !['null', 'unknown', 'undefined', ''].includes(String(rawDateVal).toLowerCase()) ? String(rawDateVal).trim() : null)
        || getVal(accepted_items?.how_we_met?.how_we_met_notes)
        || null;

      tx.set(contactDocRef.collection('interactions').doc(String(createdInteractionId)), {
        id: createdInteractionId,
        owner_user_id: uid,
        contact_id: finalContactId,
        contact_name: [finalFirstName, finalLastName].filter(Boolean).join(' '),
        interaction_type: interType,
        occurred_at: interDate,
        raw_time_expression: rawTimeExpr,
        subject: null,
        details: interDetails,
        follow_up_date: null,
        follow_up_status: 'none',
        created_by: uid,
        updated_by: uid,
        created_at: now,
        updated_at: now
      });
    }

    // Write Commitments
    const finalPhone = phone || existingContactObj?.primary_phone || existingContactObj?.mobile_phone || null;
    const finalEmail = email || existingContactObj?.primary_email || null;
    const createdCommitments = [];
    commitmentsInput.forEach((com, idx) => {
      const comId = commitmentIds[idx];
      const comDue = parseIsoOrNull(com.due_time) || com.due_time || null;
      const comDoc = {
        id: comId,
        owner_user_id: uid,
        contact_id: finalContactId,
        interaction_id: createdInteractionId,
        type: com.type || 'follow_up',
        title: com.title,
        details: com.details || null,
        due_time: comDue,
        status: 'OPEN',
        completion_time: null,
        source_input_event_id: inputEvent.id || input_event_id,
        first_name: finalFirstName || null,
        last_name: finalLastName || null,
        company_name: finalCompany || null,
        contact_snapshot: {
          first_name: finalFirstName || null,
          last_name: finalLastName || null,
          company_name: finalCompany || null,
          primary_phone: finalPhone,
          primary_email: finalEmail
        },
        created_at: now,
        updated_at: now
      };
      tx.set(db.collection('commitments').doc(String(comId)), comDoc);
      createdCommitments.push({
        id: comId,
        type: com.type || 'follow_up',
        title: com.title,
        due_time: comDue
      });
    });

    // Write Fact Provenance
    const extractedPersonDisplay = [finalFirstName, finalLastName].filter(Boolean).join(' ') || 'Unknown';
    tx.set(db.collection('fact_provenance').doc(String(provId1)), {
      id: provId1,
      owner_user_id: uid,
      input_event_id: inputEvent.id || input_event_id,
      candidate_fact_id: candFactId,
      target_type: 'contact',
      target_id: finalContactId,
      target_reference: `contacts:${finalContactId}`,
      fact_type: 'person_contact',
      source_excerpt: `Extracted person: ${extractedPersonDisplay}`,
      confirmation_time: now,
      created_at: now
    });

    tx.set(db.collection('fact_provenance').doc(String(provId2)), {
      id: provId2,
      owner_user_id: uid,
      input_event_id: inputEvent.id || input_event_id,
      candidate_fact_id: candFactId,
      target_type: createdInteractionId ? 'interaction' : 'contact',
      target_id: createdInteractionId || finalContactId,
      target_reference: createdInteractionId ? `interactions:${createdInteractionId}` : `contacts:${finalContactId}`,
      fact_type: 'interaction',
      source_excerpt: inputEvent.raw_content,
      confirmation_time: now,
      created_at: now
    });

    // Update Input Event and Candidate Fact
    tx.update(eventRef, {
      processing_status: 'COMMITTED',
      polished_content: (typeof polished_memory === 'string' && polished_memory.trim())
        ? polished_memory.trim()
        : (inputEvent.polished_content || null),
      updated_at: now
    });

    if (candRef) {
      tx.update(candRef, { status: 'ACCEPTED', updated_at: now });
    }

    return {
      success: true,
      contact_id: finalContactId,
      input_event_id: inputEvent.id || input_event_id,
      commitments: createdCommitments
    };
  });
}

async function getContactHistoryFirestore(userId, contactId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const contactRef = db.collection('contacts').doc(String(contactId));
  const cSnap = await contactRef.get();

  if (!cSnap.exists || isSchemaSampleDoc(cSnap) || String(cSnap.data().owner_user_id) !== uid) {
    const err = new Error('Contact not found or unauthorized');
    err.statusCode = 404;
    throw err;
  }

  const histSnap = await contactRef.collection('history').get();
  const historyRows = histSnap.docs.filter((d) => !isSchemaSampleDoc(d)).map(serializeDoc);

  // Enrich with source input_event and candidate_fact metadata
  const eventIds = Array.from(new Set(historyRows.map((h) => h.source_input_event_id).filter(Boolean)));
  const candIds = Array.from(new Set(historyRows.map((h) => h.candidate_fact_id).filter(Boolean)));

  const [eventDocs, candDocs] = await Promise.all([
    Promise.all(eventIds.map((id) => db.collection('input_events').doc(String(id)).get())),
    Promise.all(candIds.map((id) => db.collection('candidate_facts').doc(String(id)).get()))
  ]);

  const eventMap = {};
  eventDocs.forEach((d) => {
    if (d.exists && String(d.data().owner_user_id) === uid) eventMap[String(d.id)] = d.data();
  });

  const candMap = {};
  candDocs.forEach((d) => {
    if (d.exists && String(d.data().owner_user_id) === uid) candMap[String(d.id)] = d.data();
  });

  const enriched = historyRows
    .map((h) => {
      const ev = h.source_input_event_id ? eventMap[String(h.source_input_event_id)] : null;
      const cf = h.candidate_fact_id ? candMap[String(h.candidate_fact_id)] : null;
      return {
        ...h,
        is_current: h.is_current ? 1 : 0,
        source_raw_content: ev ? ev.raw_content : null,
        capture_time: ev ? ev.capture_time : null,
        candidate_type: cf ? cf.candidate_type : null
      };
    })
    .sort((a, b) => {
      if (b.is_current !== a.is_current) return b.is_current - a.is_current;
      const va = a.valid_from ? new Date(a.valid_from).getTime() : 0;
      const vb = b.valid_from ? new Date(b.valid_from).getTime() : 0;
      if (vb !== va) return vb - va;
      return Number(b.id || 0) - Number(a.id || 0);
    });

  const cData = cSnap.data();
  return {
    contact: {
      id: cData.id,
      first_name: cData.first_name,
      last_name: cData.last_name,
      company_name: cData.company_name
    },
    history: enriched
  };
}

/**
 * Firestore Synthetic Demo Dataset Reset (Strictly isolated to verified is_demo_account = true users)
 */
async function resetDemoDataFirestore(targetUserId = null) {
  const db = getDb();

  let userSnap = null;
  if (targetUserId) {
    userSnap = await db.collection('users').doc(String(targetUserId)).get();
  } else {
    const q = await db
      .collection('users')
      .where('username', '==', 'dossier_demo')
      .where('is_demo_account', '==', true)
      .limit(1)
      .get();
    if (!q.empty) userSnap = q.docs[0];
  }

  if (!userSnap || !userSnap.exists) {
    throw new Error("No verified demo account found. Please run setup_demo_account first.");
  }

  const user = userSnap.data();
  if (!user.is_demo_account) {
    throw new Error(`SECURITY VIOLATION: Account '${user.username}' is NOT a demo account. Reset blocked.`);
  }

  const uid = String(user.id || userSnap.id);

  // Delete all demo-owned records across top-level collections + subcollections
  const contactsSnap = await db.collection('contacts').where('owner_user_id', '==', uid).get();
  for (const cDoc of contactsSnap.docs) {
    await Promise.all([
      deleteQueryInBatches(db, cDoc.ref.collection('interactions')),
      deleteQueryInBatches(db, cDoc.ref.collection('relationships')),
      deleteQueryInBatches(db, cDoc.ref.collection('history')),
      deleteQueryInBatches(db, cDoc.ref.collection('contact_phones')),
      deleteQueryInBatches(db, cDoc.ref.collection('contact_emails')),
      deleteQueryInBatches(db, cDoc.ref.collection('contact_addresses'))
    ]);
  }

  await Promise.all([
    deleteQueryInBatches(db, db.collection('fact_provenance').where('owner_user_id', '==', uid)),
    deleteQueryInBatches(db, db.collection('commitments').where('owner_user_id', '==', uid)),
    deleteQueryInBatches(db, db.collection('candidate_facts').where('owner_user_id', '==', uid)),
    deleteQueryInBatches(db, db.collection('input_events').where('owner_user_id', '==', uid)),
    deleteQueryInBatches(db, db.collection('sources').where('owner_user_id', '==', uid)),
    deleteQueryInBatches(db, db.collection('contacts').where('owner_user_id', '==', uid))
  ]);

  // Re-seed 6 synthetic demo contacts + 3 commitments transactionally
  const demoSeedContacts = [
    {
      first_name: 'Robert', nickname: 'Bob', last_name: 'Smith',
      job_title: 'Managing Director', company_name: 'TechVentures',
      primary_phone: '+14155558899', mobile_phone: '+14155558899', primary_email: 'bob@techventures.com',
      personal_notes: 'Key venture capital partner and advisor. Prefers WhatsApp or direct call.',
      interests: 'Early-stage AI, venture capital, cloud infrastructure',
      how_we_met_notes: 'Met at Tech Startup Summit 2023'
    },
    {
      first_name: 'Michael', last_name: 'Scott',
      job_title: 'Regional Manager', company_name: 'Dunder Mifflin',
      primary_phone: '+15705550100', mobile_phone: '+15705550100', primary_email: 'mscott@dundermifflin.com',
      personal_notes: 'Paper supply contact in Pennsylvania. Quirky personality.',
      how_we_met_notes: 'Met at Paper Supply Expo in Scranton'
    },
    {
      first_name: 'Michael', last_name: 'Chang',
      job_title: 'Partner', company_name: 'Pacific VC',
      primary_phone: '+14155550199', mobile_phone: '+14155550199', primary_email: 'mchang@pacificvc.com',
      personal_notes: 'Fintech and deep-tech investor based in San Francisco.',
      interests: 'Fintech, autonomous agents, cross-border payments',
      how_we_met_notes: 'Introduced by David Miller at Sand Hill Road conference'
    },
    {
      first_name: 'John', last_name: 'Doe',
      job_title: 'Principal Systems Architect', company_name: 'IBM',
      primary_phone: '+12065550144', mobile_phone: '+12065550144', primary_email: 'john.doe@ibm.com',
      personal_notes: 'Enterprise cloud architect. Leads hybrid cloud integrations.',
      how_we_met_notes: 'Met at Cloud Migration Summit 2022'
    },
    {
      first_name: 'Marcus', last_name: 'Vance',
      job_title: 'Technology Investor', company_name: 'Apex Ventures',
      primary_phone: '+14155559012', mobile_phone: '+14155559012', primary_email: 'marcus@apexventures.io',
      met_context: 'Met on flight coming back from California',
      met_place: 'SFO to JFK Flight',
      how_we_met_notes: 'Technology investor seated next to me on the return flight from California. Discussed B2B SaaS and AI infrastructure.',
      personal_notes: 'Early-stage technology investor focused on enterprise AI.',
      interests: 'Enterprise SaaS, angel investing, California tech ecosystem'
    },
    {
      first_name: 'Elena', last_name: 'Rostova',
      job_title: 'Head of AI Research', company_name: 'Apex AI Lab',
      primary_phone: '+14155550111', mobile_phone: '+14155550122', primary_email: 'elena@apexailab.com',
      personal_notes: 'Key AI researcher. Has both office (+1 415-555-0111) and direct mobile (+1 415-555-0122).',
      how_we_met_notes: 'Collaborated on foundation model evaluation'
    }
  ];

  const now = new Date().toISOString();
  const nextWeek = new Date(Date.now() + 7 * 86400000).toISOString().split('T')[0];
  const inThreeDays = new Date(Date.now() + 3 * 86400000).toISOString().split('T')[0];

  return db.runTransaction(async (tx) => {
    const counterState = await readCounterState(db, tx);
    const contactIds = allocateFromCounterState(counterState, 'contacts', demoSeedContacts.length);
    const cmIds = allocateFromCounterState(counterState, 'commitments', 3);

    writeCounterState(tx, counterState);

    demoSeedContacts.forEach((c, idx) => {
      const cid = contactIds[idx];
      const docData = {
        id: cid,
        owner_user_id: uid,
        created_by: uid,
        updated_by: uid,
        last_name: null,
        ...c,
        source_ids: [],
        source_names_array: [],
        source_names: null,
        last_contact: null,
        created_at: now,
        updated_at: now
      };
      docData.search_tokens = buildContactSearchTokens(docData);
      tx.set(db.collection('contacts').doc(String(cid)), docData);
    });

    const commitmentsSeed = [
      {
        id: cmIds[0],
        contact_id: contactIds[0],
        first_name: 'Robert', last_name: 'Smith', company_name: 'TechVentures',
        title: 'Send quarterly investor update to Bob Smith',
        details: 'Share Dossier traction metrics and Sprint 3A Gemini update.',
        type: 'follow_up',
        due_time: inThreeDays
      },
      {
        id: cmIds[1],
        contact_id: contactIds[2],
        first_name: 'Michael', last_name: 'Chang', company_name: 'Pacific VC',
        title: 'Review Pacific VC term sheet from Michael Chang',
        details: 'Evaluate lead investor terms for seed round.',
        type: 'deliverable',
        due_time: nextWeek
      },
      {
        id: cmIds[2],
        contact_id: contactIds[4],
        first_name: 'Marcus', last_name: 'Vance', company_name: 'Apex Ventures',
        title: 'Follow up with Marcus Vance regarding AI infrastructure',
        details: 'Send pitch deck discussed on flight back from California.',
        type: 'follow_up',
        due_time: inThreeDays
      }
    ];

    commitmentsSeed.forEach((cm) => {
      tx.set(db.collection('commitments').doc(String(cm.id)), {
        ...cm,
        owner_user_id: uid,
        status: 'OPEN',
        interaction_id: null,
        source_input_event_id: null,
        contact_snapshot: {
          first_name: cm.first_name,
          last_name: cm.last_name,
          company_name: cm.company_name,
          primary_phone: demoSeedContacts.find((d, i) => contactIds[i] === cm.contact_id)?.primary_phone || null,
          primary_email: demoSeedContacts.find((d, i) => contactIds[i] === cm.contact_id)?.primary_email || null
        },
        created_at: now,
        updated_at: now
      });
    });

    return {
      success: true,
      demoUserId: user.id || uid,
      demoUsername: user.username,
      contacts_count: 6,
      commitments_count: 3,
      contacts: {
        bobId: contactIds[0],
        michaelScottId: contactIds[1],
        michaelChangId: contactIds[2],
        johnId: contactIds[3],
        marcusId: contactIds[4],
        elenaId: contactIds[5]
      }
    };
  });
}

module.exports = {
  createInputEvent,
  createCandidateFactAndCompleteAnalysis,
  getContactForUser,
  commitTellDossierFirestore,
  getContactHistoryFirestore,
  resetDemoDataFirestore
};
