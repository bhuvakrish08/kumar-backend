/**
 * Cloud Firestore Data Access Layer (Core Entities)
 *
 * Implements owner-scoped CRUD, denormalized search tokens, pagination,
 * atomic transactions, and batch cleanup for:
 * - users, password_resets
 * - contacts (+ subcollections interactions, relationships, history, contact_phones/emails/addresses)
 * - sources (+ denormalized contact_sources sync)
 * - commitments (+ denormalized contact_snapshot)
 */

const { FieldPath } = require('firebase-admin/firestore');
const { admin, getDb } = require('../../../config/firebase');
const { buildNarrative } = require('../../../lib/narrative');
const { parseIsoSafe, parseTimeOrMax, toIsoIfTimestamp } = require('../../../lib/sharedHelpers');

function isSchemaSampleDoc(docOrSnap) {
  if (!docOrSnap) return false;
  if (docOrSnap.id === '_schema') return true;
  const data = typeof docOrSnap.data === 'function' ? docOrSnap.data() : docOrSnap;
  return Boolean(
    data &&
    (data._isSchemaSample === true ||
      data._schemaSystem === 'dossier-firebase-init' ||
      String(data.id) === '_schema')
  );
}

function serializeDoc(docSnap) {
  if (!docSnap || !docSnap.exists) return null;
  const data = docSnap.data() || {};
  const out = { id: data.id !== undefined ? data.id : docSnap.id };
  for (const [k, v] of Object.entries(data)) {
    if (k === 'search_tokens') continue; // Internal search index field
    out[k] = toIsoIfTimestamp(v);
  }
  return out;
}

function parseDocId(rawId) {
  if (rawId === undefined || rawId === null) return null;
  const s = String(rawId).trim();
  if (!s) return null;
  return s;
}

function normalizeOwnerId(ownerId) {
  if (ownerId === undefined || ownerId === null) return null;
  return String(ownerId);
}

const inFlightByDb = new WeakMap();

function coalesceInFlight(db, key, factory) {
  let dbMap = inFlightByDb.get(db);
  if (!dbMap) {
    dbMap = new Map();
    inFlightByDb.set(db, dbMap);
  }
  if (dbMap.has(key)) {
    return dbMap.get(key);
  }
  const p = Promise.resolve()
    .then(factory)
    .finally(() => {
      dbMap.delete(key);
    });
  dbMap.set(key, p);
  return p;
}

/**
 * Reads system/counters once during a transaction's read phase so multiple sequential IDs
 * can be reserved cleanly before any writes occur (strict read-before-write compliance).
 */
async function readCounterState(db, tx) {
  const counterRef = db.collection('system').doc('counters');
  const snap = await tx.get(counterRef);
  return {
    counterRef,
    baseData: snap.exists ? (snap.data() || {}) : {},
    pending: {}
  };
}

function allocateFromCounterState(state, entityKey, count = 1) {
  const start = state.pending[entityKey] !== undefined
    ? state.pending[entityKey]
    : (typeof state.baseData[entityKey] === 'number' ? state.baseData[entityKey] : 10000);
  const allocated = [];
  let cursor = start;
  for (let i = 0; i < count; i++) {
    cursor += 1;
    allocated.push(cursor);
  }
  if (count > 0) {
    state.pending[entityKey] = cursor;
  }
  return allocated;
}

function allocateOneCounterId(state, entityKey) {
  return allocateFromCounterState(state, entityKey, 1)[0];
}

function writeCounterState(tx, state) {
  if (!state || !state.pending || Object.keys(state.pending).length === 0) return;
  tx.set(
    state.counterRef,
    { ...state.pending, updated_at: admin.firestore.FieldValue.serverTimestamp() },
    { merge: true }
  );
}

/**
 * Generates an atomic monotonically increasing integer ID stored in system/counters.
 * Note: For transactions needing multiple IDs or subsequent tx.get() reads, use
 * readCounterState + allocateFromCounterState + writeCounterState instead.
 */
async function nextCounterId(db, entityKey, tx = null) {
  const counterRef = db.collection('system').doc('counters');
  if (tx) {
    const snap = await tx.get(counterRef);
    const current = snap.exists && typeof snap.data()[entityKey] === 'number' ? snap.data()[entityKey] : 10000;
    const nextVal = current + 1;
    tx.set(counterRef, { [entityKey]: nextVal, updated_at: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    return nextVal;
  }

  return db.runTransaction(async (innerTx) => {
    const snap = await innerTx.get(counterRef);
    const current = snap.exists && typeof snap.data()[entityKey] === 'number' ? snap.data()[entityKey] : 10000;
    const nextVal = current + 1;
    innerTx.set(counterRef, { [entityKey]: nextVal, updated_at: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    return nextVal;
  });
}

async function commitOpsInBatches(db, opFns = [], chunkSize = 450) {
  if (!Array.isArray(opFns) || opFns.length === 0) return 0;
  let committed = 0;
  for (let i = 0; i < opFns.length; i += chunkSize) {
    const batch = db.batch();
    const slice = opFns.slice(i, i + chunkSize);
    for (const fn of slice) {
      fn(batch);
    }
    await batch.commit();
    committed += slice.length;
  }
  return committed;
}

function dedupeSourceNames(names = []) {
  const map = new Map();
  for (const raw of names || []) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (!map.has(lower)) {
      map.set(lower, clean);
    }
  }
  return Array.from(map.values());
}

function buildAlignedSourceFields(pairs = []) {
  const byId = new Map();
  for (const item of pairs) {
    if (!item || !item.id || !item.name) continue;
    const idStr = String(item.id);
    if (!byId.has(idStr)) {
      byId.set(idStr, { id: idStr, name: String(item.name) });
    }
  }
  const sorted = Array.from(byId.values()).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const sourceIds = sorted.map((p) => p.id);
  const sourceNamesArray = sorted.map((p) => p.name);
  const sourceNamesCsv = sourceNamesArray.join(', ') || null;
  return { sourceIds, sourceNamesArray, sourceNamesCsv };
}

function buildContactSearchTokens(contact = {}) {
  const parts = [
    contact.first_name,
    contact.middle_name,
    contact.last_name,
    contact.nickname,
    contact.company_name,
    contact.job_title,
    contact.primary_email,
    contact.primary_phone,
    contact.mobile_phone,
    contact.spouse_name,
    contact.introduced_by_name,
    contact.met_context,
    contact.met_place,
    contact.how_we_met_notes,
    contact.work_city,
    contact.work_state,
    contact.work_country,
    contact.interests,
    contact.personal_notes,
    contact.source_names
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const words = parts
    .replace(/[^a-z0-9+@._-\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  return Array.from(new Set(words)).slice(0, 250);
}

function contactMatchesQuery(contact, queryStr) {
  const q = (queryStr || '').toLowerCase().trim();
  if (!q) return true;
  const haystack = [
    contact.first_name,
    contact.middle_name,
    contact.last_name,
    contact.nickname,
    contact.company_name,
    contact.job_title,
    contact.primary_email,
    contact.primary_phone,
    contact.mobile_phone,
    contact.spouse_name,
    contact.introduced_by_name,
    contact.met_context,
    contact.met_place,
    contact.how_we_met_notes,
    contact.work_city,
    contact.work_state,
    contact.work_country,
    contact.interests,
    contact.personal_notes,
    contact.source_names
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
}

async function deleteQueryInBatches(db, queryRef) {
  const snap = await queryRef.get();
  if (snap.empty) return 0;

  let deleted = 0;
  const docs = snap.docs.filter((d) => !isSchemaSampleDoc(d));
  for (let i = 0; i < docs.length; i += 450) {
    const batch = db.batch();
    const slice = docs.slice(i, i + 450);
    slice.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    deleted += slice.length;
  }
  return deleted;
}

// =========================================================================
// USERS & PASSWORD RESETS
// =========================================================================

async function getUserById(userId) {
  const uid = parseDocId(userId);
  if (!uid || uid === '_schema') return null;
  const db = getDb();
  const snap = await db.collection('users').doc(uid).get();
  if (snap.exists && !isSchemaSampleDoc(snap)) return serializeDoc(snap);

  if (!isNaN(Number(uid))) {
    const qSnap = await db.collection('users').where('id', '==', Number(uid)).limit(1).get();
    if (!qSnap.empty && !isSchemaSampleDoc(qSnap.docs[0])) return serializeDoc(qSnap.docs[0]);
  }
  return null;
}

async function getUserByFirebaseUid(uid) {
  if (!uid) return null;
  const db = getDb();
  const qSnap = await db.collection('users').where('firebase_uid', '==', String(uid)).limit(5).get();
  const valid = qSnap.docs.find((d) => !isSchemaSampleDoc(d));
  return valid ? serializeDoc(valid) : null;
}

async function getUserByUsernameOrEmail(identifier) {
  const db = getDb();
  const raw = String(identifier || '').trim();
  const lower = raw.toLowerCase();

  const pickValid = (qSnap) => {
    const found = qSnap.docs.find((d) => !isSchemaSampleDoc(d));
    return found ? serializeDoc(found) : null;
  };

  if (raw.includes('@')) {
    const [byEmail, byEmailExact] = await Promise.all([
      db.collection('users').where('email_lower', '==', lower).limit(5).get(),
      db.collection('users').where('email', '==', lower).limit(5).get()
    ]);
    const emailMatch = pickValid(byEmail) || pickValid(byEmailExact);
    if (emailMatch) return emailMatch;

    const [byUsername, byUsernameLower] = await Promise.all([
      db.collection('users').where('username', '==', raw).limit(5).get(),
      db.collection('users').where('username_lower', '==', lower).limit(5).get()
    ]);
    return pickValid(byUsername) || pickValid(byUsernameLower);
  }

  const [byUsername, byUsernameLower] = await Promise.all([
    db.collection('users').where('username', '==', raw).limit(5).get(),
    db.collection('users').where('username_lower', '==', lower).limit(5).get()
  ]);
  const usernameMatch = pickValid(byUsername) || pickValid(byUsernameLower);
  if (usernameMatch) return usernameMatch;

  const [byEmail, byEmailExact] = await Promise.all([
    db.collection('users').where('email_lower', '==', lower).limit(5).get(),
    db.collection('users').where('email', '==', lower).limit(5).get()
  ]);
  return pickValid(byEmail) || pickValid(byEmailExact);
}

async function getUserByEmail(email) {
  const db = getDb();
  const lower = String(email || '').trim().toLowerCase();
  const pickValid = (qSnap) => {
    const found = qSnap.docs.find((d) => !isSchemaSampleDoc(d));
    return found ? serializeDoc(found) : null;
  };

  const [byEmailLower, byEmail] = await Promise.all([
    db.collection('users').where('email_lower', '==', lower).limit(5).get(),
    db.collection('users').where('email', '==', lower).limit(5).get()
  ]);
  return pickValid(byEmailLower) || pickValid(byEmail);
}

async function createUser({ username, name, full_name, email, mobile_no, password_hash, firebase_uid = null, phone_region = null, timezone = 'UTC', is_demo_account = false }) {
  const db = getDb();
  const cleanUsername = String(username || '').trim();
  const lowerUsername = cleanUsername.toLowerCase();
  const lowerEmail = email ? email.trim().toLowerCase() : null;

  return db.runTransaction(async (tx) => {
    const existingByLower = await tx.get(
      db.collection('users').where('username_lower', '==', lowerUsername).limit(1)
    );
    const existingByExact = await tx.get(
      db.collection('users').where('username', '==', cleanUsername).limit(1)
    );
    if (!existingByLower.empty || !existingByExact.empty) {
      const err = new Error('A user with this username already exists');
      err.statusCode = 400;
      throw err;
    }

    if (lowerEmail) {
      const existingByEmailLower = await tx.get(
        db.collection('users').where('email_lower', '==', lowerEmail).limit(1)
      );
      const existingByEmail = await tx.get(
        db.collection('users').where('email', '==', lowerEmail).limit(1)
      );
      if (!existingByEmailLower.empty || !existingByEmail.empty) {
        const err = new Error('A user with this email address already exists');
        err.statusCode = 400;
        throw err;
      }
    }

    const counterState = await readCounterState(db, tx);
    const userId = allocateOneCounterId(counterState, 'users');
    const now = new Date().toISOString();
    const docData = {
      id: userId,
      username: cleanUsername,
      username_lower: lowerUsername,
      name: name || cleanUsername,
      full_name: full_name || name || cleanUsername,
      email: lowerEmail,
      email_lower: lowerEmail,
      mobile_no: mobile_no || null,
      password: password_hash || null,
      password_hash: password_hash || null,
      firebase_uid: firebase_uid || null,
      phone_region: phone_region || null,
      timezone: timezone || 'UTC',
      is_demo_account: Boolean(is_demo_account),
      role: is_demo_account ? 'demo' : 'owner',
      permissions: [],
      status: 'active',
      isActive: true,
      created_at: now,
      updated_at: now
    };

    writeCounterState(tx, counterState);
    tx.set(db.collection('users').doc(String(userId)), docData);
    return { ...docData };
  });
}

async function updateUserFields(userId, fields) {
  const uid = parseDocId(userId);
  if (!uid || uid === '_schema') {
    const err = new Error('User not found');
    err.statusCode = 404;
    throw err;
  }
  const db = getDb();
  let targetRef = db.collection('users').doc(uid);
  let snap = await targetRef.get();
  if (!snap.exists && !isNaN(Number(uid))) {
    const qSnap = await db.collection('users').where('id', '==', Number(uid)).limit(1).get();
    if (!qSnap.empty) {
      snap = qSnap.docs[0];
      targetRef = snap.ref;
    }
  }
  if (!snap.exists || isSchemaSampleDoc(snap)) {
    const err = new Error('User not found');
    err.statusCode = 404;
    throw err;
  }

  const updateData = { ...fields, updated_at: new Date().toISOString() };
  if (typeof updateData.username === 'string') {
    updateData.username_lower = updateData.username.trim().toLowerCase();
  }
  if (typeof updateData.email === 'string') {
    updateData.email = updateData.email.trim().toLowerCase();
    updateData.email_lower = updateData.email;
  }
  await targetRef.update(updateData);
  try {
    const { invalidateUserAuthCache } = require('../../../middleware/verifyFirebaseToken');
    invalidateUserAuthCache(uid);
    invalidateUserAuthCache(targetRef.id);
    if (snap.data().firebase_uid) {
      invalidateUserAuthCache(snap.data().firebase_uid);
    }
  } catch {
    // Optional cache invalidation
  }
  return { ...serializeDoc(snap), ...updateData };
}

/**
 * Performs a single-document Firestore conditional transaction to record `firebase_uid`
 * on an existing Firestore `users` document, refusing to overwrite if already mapped
 * to a different UID. Note: Firebase Auth user creation and this Firestore write are
 * separate service operations, not a single distributed cross-service atomic transaction.
 */
async function linkUserFirebaseUid(userId, firebaseUid, dbOverride = null) {
  const uid = parseDocId(userId);
  const fbUid = String(firebaseUid || '').trim();
  if (!uid || !fbUid) {
    throw new Error('Both userId and firebaseUid are required to link Firebase Authentication UID');
  }
  const db = dbOverride || getDb();
  return db.runTransaction(async (tx) => {
    const userRef = db.collection('users').doc(uid);
    const snap = await tx.get(userRef);
    if (!snap.exists || isSchemaSampleDoc(snap)) {
      const err = new Error(`User ${uid} not found`);
      err.statusCode = 404;
      throw err;
    }
    const existingFbUid = snap.data().firebase_uid;
    if (existingFbUid && existingFbUid !== fbUid) {
      const err = new Error(`Conflict: user ${uid} is already mapped to a different firebase_uid`);
      err.statusCode = 409;
      throw err;
    }
    if (existingFbUid === fbUid) {
      return { id: snap.data().id || uid, firebase_uid: fbUid, alreadyLinked: true };
    }
    const now = new Date().toISOString();
    tx.update(userRef, { firebase_uid: fbUid, updated_at: now });
    return { id: snap.data().id || uid, firebase_uid: fbUid, alreadyLinked: false };
  });
}

async function createPasswordReset({ user_id, email, otp, expires_at }) {
  const db = getDb();
  const lowerEmail = email.trim().toLowerCase();

  // Mark previous unused OTPs for this email as used (chunked <=450 ops)
  const oldSnap = await db
    .collection('password_resets')
    .where('email', '==', lowerEmail)
    .where('used', '==', false)
    .get();

  if (!oldSnap.empty) {
    const ops = oldSnap.docs.map((d) => (batch) => batch.update(d.ref, { used: true }));
    await commitOpsInBatches(db, ops, 450);
  }

  const resetId = await nextCounterId(db, 'password_resets');
  const payload = {
    id: resetId,
    user_id: String(user_id),
    email: lowerEmail,
    otp: String(otp),
    expires_at: expires_at instanceof Date ? expires_at.toISOString() : String(expires_at),
    used: false,
    created_at: new Date().toISOString()
  };

  await db.collection('password_resets').doc(String(resetId)).set(payload);
  return payload;
}

async function getLatestPasswordReset(email, otp) {
  const db = getDb();
  const lowerEmail = email.trim().toLowerCase();
  const snap = await db
    .collection('password_resets')
    .where('email', '==', lowerEmail)
    .where('otp', '==', String(otp).trim())
    .get();

  if (snap.empty) return null;
  const rows = snap.docs.map(serializeDoc).sort((a, b) => Number(b.id) - Number(a.id));
  return rows[0];
}

async function markPasswordResetUsed(resetId) {
  const db = getDb();
  await db.collection('password_resets').doc(String(resetId)).update({ used: true });
}

async function updateUserPasswordHash(userId, newBcryptHash, dbOverride = null) {
  const uid = parseDocId(userId);
  if (!uid || uid === '_schema') {
    const err = new Error('User not found');
    err.statusCode = 404;
    throw err;
  }
  const db = dbOverride || getDb();
  let targetRef = db.collection('users').doc(uid);
  let snap = await targetRef.get();
  if (!snap.exists && !isNaN(Number(uid))) {
    const qSnap = await db.collection('users').where('id', '==', Number(uid)).limit(1).get();
    if (!qSnap.empty) {
      snap = qSnap.docs[0];
      targetRef = snap.ref;
    }
  }
  if (!snap.exists || isSchemaSampleDoc(snap)) {
    const err = new Error('User not found');
    err.statusCode = 404;
    throw err;
  }
  const now = new Date().toISOString();
  await targetRef.update({
    password: newBcryptHash,
    password_hash: newBcryptHash,
    password_reset_required: false,
    updated_at: now
  });
  try {
    const { invalidateUserAuthCache } = require('../../../middleware/verifyFirebaseToken');
    invalidateUserAuthCache(uid);
    invalidateUserAuthCache(targetRef.id);
  } catch {
    // Optional cache invalidation
  }
  return { id: snap.data().id !== undefined ? snap.data().id : snap.id, updated_at: now };
}

// =========================================================================
// SOURCES & CONTACT_SOURCES SYNC
// =========================================================================

async function listSources(userId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  if (!uid || uid === '_schema') return [];
  return coalesceInFlight(db, `listSources:${uid}`, async () => {
    const snap = await db.collection('sources').where('owner_user_id', '==', uid).get();
    const rows = snap.docs
      .filter((d) => !isSchemaSampleDoc(d))
      .map(serializeDoc)
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    return rows.map((s) => ({
      id: s.id,
      name: s.name,
      contact_count: Number(s.contact_count || 0)
    }));
  });
}

async function createSource(userId, rawName) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const trimmedName = String(rawName || '').trim();
  const lower = trimmedName.toLowerCase();

  const existing = await db
    .collection('sources')
    .where('owner_user_id', '==', uid)
    .where('name_lower', '==', lower)
    .limit(1)
    .get();

  if (!existing.empty) {
    const err = new Error(`Source tag "${existing.docs[0].data().name}" already exists`);
    err.statusCode = 400;
    throw err;
  }

  const sourceId = await nextCounterId(db, 'sources');
  const now = new Date().toISOString();
  const docData = {
    id: sourceId,
    name: trimmedName,
    name_lower: lower,
    owner_user_id: uid,
    created_by: uid,
    contact_count: 0,
    created_at: now,
    updated_at: now
  };

  await db.collection('sources').doc(String(sourceId)).set(docData);
  return { id: sourceId, name: trimmedName, contact_count: 0 };
}

async function renameSource(userId, sourceId, newName) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const trimmedName = String(newName || '').trim();
  const lower = trimmedName.toLowerCase();
  const srcRef = db.collection('sources').doc(String(sourceId));
  const srcSnap = await srcRef.get();

  if (!srcSnap.exists || String(srcSnap.data().owner_user_id) !== uid) {
    const err = new Error('Source tag not found');
    err.statusCode = 404;
    throw err;
  }

  const dup = await db
    .collection('sources')
    .where('owner_user_id', '==', uid)
    .where('name_lower', '==', lower)
    .get();

  const hasOther = dup.docs.some((d) => String(d.id) !== String(sourceId));
  if (hasOther) {
    const err = new Error(`Another source tag named "${trimmedName}" already exists`);
    err.statusCode = 400;
    throw err;
  }

  const oldName = srcSnap.data().name;
  await srcRef.update({ name: trimmedName, name_lower: lower });

  // Build authoritative sourceId -> name map & fetch referencing contacts concurrently
  const [ownerSourcesSnap, contactsSnap] = await Promise.all([
    db.collection('sources').where('owner_user_id', '==', uid).get(),
    db.collection('contacts')
      .where('owner_user_id', '==', uid)
      .where('source_ids', 'array-contains', String(sourceId))
      .get()
  ]);
  const sourceNameById = new Map();
  ownerSourcesSnap.docs.forEach((d) => {
    sourceNameById.set(String(d.id), d.id === String(sourceId) ? trimmedName : d.data().name);
  });

  if (!contactsSnap.empty) {
    const ops = contactsSnap.docs.map((docSnap) => (batch) => {
      const data = docSnap.data();
      const rawIds = Array.isArray(data.source_ids) ? data.source_ids.map(String) : [];
      const rawNames = Array.isArray(data.source_names_array) ? data.source_names_array : [];
      const pairs = rawIds.map((sId, i) => ({
        id: sId,
        name: sourceNameById.get(sId) || (sId === String(sourceId) ? trimmedName : (rawNames[i] === oldName ? trimmedName : (rawNames[i] || sId)))
      }));
      const { sourceIds, sourceNamesArray, sourceNamesCsv } = buildAlignedSourceFields(pairs);
      batch.update(docSnap.ref, {
        source_ids: sourceIds,
        source_names_array: sourceNamesArray,
        source_names: sourceNamesCsv,
        search_tokens: buildContactSearchTokens({ ...data, source_names: sourceNamesCsv || '' })
      });
    });
    await commitOpsInBatches(db, ops, 450);
  }

  return { id: srcSnap.data().id || sourceId, name: trimmedName };
}

async function deleteSource(userId, sourceId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const srcRef = db.collection('sources').doc(String(sourceId));
  const srcSnap = await srcRef.get();

  if (!srcSnap.exists || String(srcSnap.data().owner_user_id) !== uid) {
    const err = new Error('Source tag not found');
    err.statusCode = 404;
    throw err;
  }

  const [ownerSourcesSnap, contactsSnap] = await Promise.all([
    db.collection('sources').where('owner_user_id', '==', uid).get(),
    db.collection('contacts')
      .where('owner_user_id', '==', uid)
      .where('source_ids', 'array-contains', String(sourceId))
      .get()
  ]);
  const sourceNameById = new Map();
  ownerSourcesSnap.docs.forEach((d) => {
    if (String(d.id) !== String(sourceId)) {
      sourceNameById.set(String(d.id), d.data().name);
    }
  });

  const ops = contactsSnap.docs.map((docSnap) => (batch) => {
    const data = docSnap.data();
    const rawIds = Array.isArray(data.source_ids) ? data.source_ids.map(String) : [];
    const remainingPairs = [];
    rawIds.forEach((sId) => {
      if (sId !== String(sourceId)) {
        const resolvedName = sourceNameById.get(sId);
        if (resolvedName) remainingPairs.push({ id: sId, name: resolvedName });
      }
    });
    const { sourceIds, sourceNamesArray, sourceNamesCsv } = buildAlignedSourceFields(remainingPairs);
    batch.update(docSnap.ref, {
      source_ids: sourceIds,
      source_names_array: sourceNamesArray,
      source_names: sourceNamesCsv,
      search_tokens: buildContactSearchTokens({ ...data, source_names: sourceNamesCsv || '' })
    });
  });
  ops.push((batch) => batch.delete(srcRef));
  await commitOpsInBatches(db, ops, 450);
}

/**
 * Resolves and deduplicates source tags inside an active Firestore transaction or standalone.
 * Reads before writes strictly honored when running in transaction mode.
 */
async function resolveSourceDocsForUser(db, uid, names = [], tx = null) {
  const uniqueNames = dedupeSourceNames(names);
  if (uniqueNames.length === 0) return [];
  return Promise.all(
    uniqueNames.map(async (cleanName) => {
      const lower = cleanName.toLowerCase();
      const q = db
        .collection('sources')
        .where('owner_user_id', '==', uid)
        .where('name_lower', '==', lower)
        .limit(1);
      const snap = tx ? await tx.get(q) : await q.get();
      if (!snap.empty) {
        return { ref: snap.docs[0].ref, data: snap.docs[0].data(), isNew: false };
      }
      return { name: cleanName, name_lower: lower, isNew: true };
    })
  );
}

// =========================================================================
// CONTACTS
// =========================================================================

async function listAllContacts(userId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  if (!uid || uid === '_schema') return [];
  return coalesceInFlight(db, `listAllContacts:${uid}`, async () => {
    const allRows = [];
    let lastSnap = null;
    const pageSize = 500;

    while (true) {
      let q = db
        .collection('contacts')
        .where('owner_user_id', '==', uid)
        .orderBy(FieldPath.documentId())
        .limit(pageSize);

      if (lastSnap) {
        q = q.startAfter(lastSnap);
      }

      const snap = await q.get();
      if (snap.empty) break;

      snap.docs.forEach((docSnap) => {
        if (!isSchemaSampleDoc(docSnap)) {
          allRows.push(serializeDoc(docSnap));
        }
      });
      if (snap.docs.length < pageSize) break;
      lastSnap = snap.docs[snap.docs.length - 1];
    }

    return allRows;
  });
}

function sortContactsAlphabetically(rows) {
  return rows.sort((a, b) => {
    const lnA = (a.last_name || '').toLowerCase();
    const lnB = (b.last_name || '').toLowerCase();
    if (lnA !== lnB) return lnA.localeCompare(lnB);
    const fnA = (a.first_name || '').toLowerCase();
    const fnB = (b.first_name || '').toLowerCase();
    if (fnA !== fnB) return fnA.localeCompare(fnB);
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

async function listContacts(userId, { q = '', sourceFilter = '', limit, startAfter = null } = {}) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  if (!uid || uid === '_schema') return [];
  const cleanQuery = String(q || '').trim();
  const cleanSource = String(sourceFilter || '').trim();
  const hasExplicitLimit = limit !== undefined && limit !== null;
  const maxLimit = hasExplicitLimit ? Math.max(1, Number(limit) || 500) : null;

  // Fast path: True Firestore cursor pagination when no lexical filter or case-insensitive source filter is requested
  if (hasExplicitLimit && !cleanQuery && !cleanSource) {
    let query = db
      .collection('contacts')
      .where('owner_user_id', '==', uid)
      .orderBy('last_name')
      .orderBy('first_name')
      .limit(maxLimit);

    if (startAfter) {
      const cursorRef = db.collection('contacts').doc(String(startAfter));
      const cursorSnap = await cursorRef.get();
      if (cursorSnap.exists && String(cursorSnap.data().owner_user_id) === uid) {
        query = query.startAfter(cursorSnap);
      }
    }

    const snap = await query.get();
    const rows = snap.docs.filter((d) => !isSchemaSampleDoc(d)).map(serializeDoc);
    return sortContactsAlphabetically(rows);
  }

  // Untruncated / filtered retrieval (Tell Dossier, Ask Dossier, getContactsBySource, or search/source filter)
  let rows = await listAllContacts(uid);

  if (cleanSource) {
    const sourceLower = cleanSource.toLowerCase();
    rows = rows.filter((c) => {
      if (Array.isArray(c.source_names_array) && c.source_names_array.some((n) => String(n).toLowerCase() === sourceLower)) {
        return true;
      }
      if (typeof c.source_names === 'string') {
        return c.source_names.split(',').some((n) => n.trim().toLowerCase() === sourceLower);
      }
      return false;
    });
  }

  if (cleanQuery) {
    rows = rows.filter((c) => contactMatchesQuery(c, cleanQuery));
  }

  sortContactsAlphabetically(rows);

  if (startAfter) {
    const idx = rows.findIndex((r) => String(r.id) === String(startAfter));
    if (idx >= 0) rows = rows.slice(idx + 1);
  }

  return maxLimit ? rows.slice(0, maxLimit) : rows;
}

async function getContactsBySource(userId, sourceName) {
  const contacts = await listContacts(userId, { sourceFilter: sourceName, limit: null });
  return {
    source: sourceName,
    count: contacts.length,
    contacts
  };
}

async function getContactDetails(userId, contactId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const cid = parseDocId(contactId);
  if (!cid || cid === '_schema') return null;

  const contactRef = db.collection('contacts').doc(cid);
  const contactSnap = await contactRef.get();
  if (!contactSnap.exists || isSchemaSampleDoc(contactSnap)) return null;

  const contact = serializeDoc(contactSnap);
  if (String(contact.owner_user_id) !== uid) return null;

  const [interSnap, relSnap, introducerSnap] = await Promise.all([
    contactRef.collection('interactions').get(),
    contactRef.collection('relationships').get(),
    contact.introduced_by_contact_id
      ? db.collection('contacts').doc(String(contact.introduced_by_contact_id)).get()
      : Promise.resolve(null)
  ]);

  const interactions = interSnap.docs
    .filter((d) => !isSchemaSampleDoc(d))
    .map(serializeDoc)
    .sort((a, b) => {
      const da = a.occurred_at ? new Date(a.occurred_at).getTime() : 0;
      const dbTime = b.occurred_at ? new Date(b.occurred_at).getTime() : 0;
      if (dbTime !== da) return dbTime - da;
      return Number(b.id || 0) - Number(a.id || 0);
    });

  const relRaw = relSnap.docs.filter((d) => !isSchemaSampleDoc(d)).map(serializeDoc);
  const linkedIds = Array.from(new Set(relRaw.map((r) => r.related_contact_id).filter(Boolean)));
  const linkedMap = {};
  if (linkedIds.length > 0) {
    const linkedDocs = await Promise.all(
      linkedIds.map((lid) => db.collection('contacts').doc(String(lid)).get())
    );
    linkedDocs.forEach((d) => {
      if (d.exists && String(d.data().owner_user_id) === uid) {
        const c = d.data();
        linkedMap[String(d.id)] = [c.first_name, c.last_name].filter(Boolean).join(' ');
      }
    });
  }

  const relationships = relRaw
    .map((r) => ({
      ...r,
      linked_name: r.related_contact_id ? (linkedMap[String(r.related_contact_id)] || null) : null
    }))
    .sort((a, b) => (a.relationship_type || '').localeCompare(b.relationship_type || ''));

  const rawSourceIds = Array.isArray(contact.source_ids) ? contact.source_ids : [];
  const rawSourceNames = Array.isArray(contact.source_names_array) ? contact.source_names_array : [];
  const sources = rawSourceNames.map((name, idx) => ({
    id: rawSourceIds[idx] || name,
    name
  }));

  let introduced_by_contact = null;
  if (introducerSnap && introducerSnap.exists && String(introducerSnap.data().owner_user_id) === uid) {
    const ic = introducerSnap.data();
    introduced_by_contact = {
      id: ic.id,
      first_name: ic.first_name,
      last_name: ic.last_name,
      company_name: ic.company_name
    };
  }

  const narrative = (contact.narrative_override && contact.narrative_override.trim())
    || buildNarrative(contact, sources, relationships, interactions);

  return {
    contact,
    sources,
    interactions,
    relationships,
    introduced_by_contact,
    narrative
  };
}

async function syncContactDenormalizedReferences(db, uid, cid, updatedDoc, previousDoc) {
  const prevName = [previousDoc.first_name, previousDoc.last_name].filter(Boolean).join(' ');
  const nextName = [updatedDoc.first_name, updatedDoc.last_name].filter(Boolean).join(' ');
  const nameChanged = prevName !== nextName;
  const companyChanged = (previousDoc.company_name || null) !== (updatedDoc.company_name || null);
  const phoneChanged = (previousDoc.primary_phone || previousDoc.mobile_phone || null) !== (updatedDoc.primary_phone || updatedDoc.mobile_phone || null);
  const emailChanged = (previousDoc.primary_email || null) !== (updatedDoc.primary_email || null);

  if (!nameChanged && !companyChanged && !phoneChanged && !emailChanged) return;

  const ops = [];
  const contactIdVal = updatedDoc.id !== undefined ? updatedDoc.id : cid;
  const contactRef = db.collection('contacts').doc(String(cid));

  const [cmSnap, interSnap, relSnap, incomingRelSnap, introRefSnap] = await Promise.all([
    db.collection('commitments').where('owner_user_id', '==', uid).where('contact_id', '==', contactIdVal).get(),
    nameChanged ? contactRef.collection('interactions').get() : Promise.resolve({ empty: true, docs: [] }),
    nameChanged ? contactRef.collection('relationships').get() : Promise.resolve({ empty: true, docs: [] }),
    nameChanged
      ? db.collectionGroup('relationships').where('owner_user_id', '==', uid).where('related_contact_id', '==', contactIdVal).get()
      : Promise.resolve({ empty: true, docs: [] }),
    nameChanged
      ? db.collection('contacts').where('owner_user_id', '==', uid).where('introduced_by_contact_id', '==', contactIdVal).get()
      : Promise.resolve({ empty: true, docs: [] })
  ]);

  if (!cmSnap.empty) {
    const newSnapshot = {
      first_name: updatedDoc.first_name || null,
      last_name: updatedDoc.last_name || null,
      company_name: updatedDoc.company_name || null,
      primary_phone: updatedDoc.primary_phone || updatedDoc.mobile_phone || null,
      primary_email: updatedDoc.primary_email || null
    };
    cmSnap.docs.forEach((d) => {
      ops.push((batch) =>
        batch.update(d.ref, {
          first_name: newSnapshot.first_name,
          last_name: newSnapshot.last_name,
          company_name: newSnapshot.company_name,
          contact_snapshot: newSnapshot
        })
      );
    });
  }

  if (nameChanged) {
    interSnap.docs.forEach((d) => {
      ops.push((batch) => batch.update(d.ref, { contact_name: nextName }));
    });
    relSnap.docs.forEach((d) => {
      ops.push((batch) => batch.update(d.ref, { contact_name: nextName }));
    });
    incomingRelSnap.docs.forEach((d) => {
      ops.push((batch) => batch.update(d.ref, { linked_contact_name: nextName }));
    });
    introRefSnap.docs.forEach((d) => {
      ops.push((batch) => batch.update(d.ref, { introduced_by_name: nextName || null }));
    });
  }

  if (ops.length > 0) {
    await commitOpsInBatches(db, ops, 450);
  }
}

async function createContact(userId, data, sourceNames = []) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const cleanSourceNames = dedupeSourceNames(sourceNames);

  return db.runTransaction(async (tx) => {
    // READ PHASE (strictly all tx.get calls before any writes)
    let introducerName = data.introduced_by_name || null;
    let introducerId = data.introduced_by_contact_id || null;

    if (introducerId) {
      const introDocId = parseDocId(introducerId);
      if (!introDocId) {
        introducerId = null;
      } else {
        const introSnap = await tx.get(db.collection('contacts').doc(introDocId));
        if (!introSnap.exists || String(introSnap.data().owner_user_id) !== uid) {
          introducerId = null;
        } else {
          const ic = introSnap.data();
          introducerId = ic.id !== undefined ? ic.id : introDocId;
          if (!introducerName) {
            introducerName = [ic.first_name, ic.last_name].filter(Boolean).join(' ');
          }
        }
      }
    }

    const [resolvedSources, counterState] = await Promise.all([
      resolveSourceDocsForUser(db, uid, cleanSourceNames, tx),
      readCounterState(db, tx)
    ]);
    const newSourceCount = resolvedSources.filter((s) => s.isNew).length;
    const contactId = allocateOneCounterId(counterState, 'contacts');
    const newSourceIds = allocateFromCounterState(counterState, 'sources', newSourceCount);

    // WRITE PHASE
    writeCounterState(tx, counterState);

    const now = new Date().toISOString();
    const sourcePairs = [];
    let newIdx = 0;

    for (const sItem of resolvedSources) {
      if (sItem.isNew) {
        const newSrcId = newSourceIds[newIdx++];
        const srcRef = db.collection('sources').doc(String(newSrcId));
        tx.set(srcRef, {
          id: newSrcId,
          name: sItem.name,
          name_lower: sItem.name_lower,
          owner_user_id: uid,
          created_by: uid,
          contact_count: 1,
          created_at: now,
          updated_at: now
        });
        sourcePairs.push({ id: String(newSrcId), name: sItem.name });
      } else {
        tx.update(sItem.ref, { contact_count: admin.firestore.FieldValue.increment(1) });
        sourcePairs.push({ id: String(sItem.ref.id), name: sItem.data.name });
      }
    }

    const { sourceIds, sourceNamesArray, sourceNamesCsv } = buildAlignedSourceFields(sourcePairs);

    const initialEmploymentHistory = Array.isArray(data.employment_history)
      ? data.employment_history
      : (data.company_name || data.job_title)
        ? [{
            company_name: data.company_name || null,
            job_title: data.job_title || null,
            start_date: now,
            end_date: null,
            current: true,
            updated_at: now
          }]
        : [];

    const docData = {
      ...data,
      first_name: data.first_name !== undefined && data.first_name !== null ? String(data.first_name) : '',
      last_name: data.last_name !== undefined ? data.last_name : null,
      employment_history: initialEmploymentHistory,
      id: contactId,
      introduced_by_contact_id: introducerId,
      introduced_by_name: introducerName,
      owner_user_id: uid,
      created_by: uid,
      updated_by: uid,
      source_ids: sourceIds,
      source_names_array: sourceNamesArray,
      source_names: sourceNamesCsv,
      last_contact: null,
      created_at: now,
      updated_at: now
    };
    docData.search_tokens = buildContactSearchTokens(docData);

    tx.set(db.collection('contacts').doc(String(contactId)), docData);
    const { search_tokens, ...cleanContact } = docData;
    return cleanContact;
  });
}

async function updateContact(userId, contactId, data, sourceNames = []) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const cid = parseDocId(contactId);
  if (!cid) {
    const err = new Error('Invalid contact ID');
    err.statusCode = 400;
    throw err;
  }
  const cleanSourceNames = dedupeSourceNames(sourceNames);

  const result = await db.runTransaction(async (tx) => {
    // READ PHASE (strictly all tx.get calls before any writes)
    const contactRef = db.collection('contacts').doc(cid);
    const snap = await tx.get(contactRef);
    if (!snap.exists || String(snap.data().owner_user_id) !== uid) {
      const err = new Error('Contact not found');
      err.statusCode = 404;
      throw err;
    }

    const existing = snap.data();
    let introducerId = data.introduced_by_contact_id || null;
    let introducerName = data.introduced_by_name || null;

    if (introducerId) {
      const introDocId = parseDocId(introducerId);
      if (!introDocId || introDocId === cid) {
        introducerId = null;
      } else {
        const introSnap = await tx.get(db.collection('contacts').doc(introDocId));
        if (!introSnap.exists || String(introSnap.data().owner_user_id) !== uid) {
          introducerId = null;
        } else {
          const ic = introSnap.data();
          introducerId = ic.id !== undefined ? ic.id : introDocId;
          if (!introducerName) {
            introducerName = [ic.first_name, ic.last_name].filter(Boolean).join(' ');
          }
        }
      }
    }

    const oldSourceIds = Array.isArray(existing.source_ids) ? existing.source_ids.map(String) : [];
    const [resolvedSources, oldSourceSnaps, counterState] = await Promise.all([
      resolveSourceDocsForUser(db, uid, cleanSourceNames, tx),
      Promise.all(oldSourceIds.map((oldId) => tx.get(db.collection('sources').doc(oldId)))),
      readCounterState(db, tx)
    ]);
    const keptExistingIds = new Set(resolvedSources.filter((s) => !s.isNew).map((s) => String(s.ref.id)));
    const keptOldSourceSnaps = oldSourceSnaps.filter((sSnap) => !keptExistingIds.has(String(sSnap.id)));
    const newSourceCount = resolvedSources.filter((s) => s.isNew).length;
    const newSourceIds = allocateFromCounterState(counterState, 'sources', newSourceCount);

    // WRITE PHASE
    writeCounterState(tx, counterState);

    const now = new Date().toISOString();
    const sourcePairs = [];
    let newIdx = 0;

    for (const sItem of resolvedSources) {
      if (sItem.isNew) {
        const newSrcId = newSourceIds[newIdx++];
        const srcRef = db.collection('sources').doc(String(newSrcId));
        tx.set(srcRef, {
          id: newSrcId,
          name: sItem.name,
          name_lower: sItem.name_lower,
          owner_user_id: uid,
          created_by: uid,
          contact_count: 1,
          created_at: now,
          updated_at: now
        });
        sourcePairs.push({ id: String(newSrcId), name: sItem.name });
      } else {
        const sIdStr = String(sItem.ref.id);
        sourcePairs.push({ id: sIdStr, name: sItem.data.name });
        if (!oldSourceIds.includes(sIdStr)) {
          tx.update(sItem.ref, { contact_count: admin.firestore.FieldValue.increment(1) });
        }
      }
    }

    keptOldSourceSnaps.forEach((oldSnap) => {
      if (oldSnap.exists && String(oldSnap.data().owner_user_id) === uid) {
        tx.update(oldSnap.ref, {
          contact_count: admin.firestore.FieldValue.increment(-1)
        });
      }
    });

    const { sourceIds, sourceNamesArray, sourceNamesCsv } = buildAlignedSourceFields(sourcePairs);

    const prevCompany = existing.company_name || null;
    const prevTitle = existing.job_title || null;
    const nextCompany = data.company_name !== undefined ? (data.company_name || null) : prevCompany;
    const nextTitle = data.job_title !== undefined ? (data.job_title || null) : prevTitle;
    const employmentChanged = (nextCompany !== prevCompany) || (nextTitle !== prevTitle);

    let employmentHistory = Array.isArray(existing.employment_history) ? existing.employment_history.map((h) => ({ ...h })) : [];
    if (employmentHistory.length === 0 && (prevCompany || prevTitle)) {
      employmentHistory.push({
        company_name: prevCompany,
        job_title: prevTitle,
        start_date: existing.created_at || now,
        end_date: employmentChanged ? now : null,
        current: !employmentChanged,
        updated_at: existing.updated_at || now
      });
    } else if (employmentChanged) {
      employmentHistory = employmentHistory.map((h) => (
        h.current ? { ...h, current: false, end_date: h.end_date || now } : h
      ));
    }
    if (employmentChanged && (nextCompany || nextTitle)) {
      employmentHistory.push({
        company_name: nextCompany,
        job_title: nextTitle,
        start_date: now,
        end_date: null,
        current: true,
        updated_at: now
      });
    }

    const updatedDoc = {
      ...existing,
      ...data,
      first_name: (data.first_name !== undefined ? data.first_name : existing.first_name) ?? '',
      last_name: data.last_name !== undefined ? data.last_name : (existing.last_name ?? null),
      employment_history: employmentHistory,
      id: existing.id || cid,
      introduced_by_contact_id: introducerId,
      introduced_by_name: introducerName,
      owner_user_id: uid,
      updated_by: uid,
      source_ids: sourceIds,
      source_names_array: sourceNamesArray,
      source_names: sourceNamesCsv,
      updated_at: now
    };
    updatedDoc.search_tokens = buildContactSearchTokens(updatedDoc);

    tx.set(contactRef, updatedDoc);
    if (employmentChanged && (prevCompany || prevTitle)) {
      const histId = `hist_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      tx.set(contactRef.collection('history').doc(histId), {
        id: histId,
        owner_user_id: uid,
        contact_id: updatedDoc.id,
        fact_type: 'employment',
        previous_company: prevCompany,
        previous_title: prevTitle,
        new_company: nextCompany,
        new_title: nextTitle,
        is_current: false,
        recorded_at: now,
        created_at: now
      });
    }
    const { search_tokens, ...cleanContact } = updatedDoc;
    return { cleanContact, existing, updatedDoc };
  });

  await syncContactDenormalizedReferences(db, uid, cid, result.updatedDoc, result.existing);
  return result.cleanContact;
}

async function deleteContact(userId, contactId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const cid = parseDocId(contactId);
  if (!cid) {
    const err = new Error('Invalid contact ID');
    err.statusCode = 400;
    throw err;
  }
  const contactRef = db.collection('contacts').doc(cid);
  const snap = await contactRef.get();

  if (!snap.exists || String(snap.data().owner_user_id) !== uid) {
    const err = new Error('Contact not found');
    err.statusCode = 404;
    throw err;
  }

  const existing = snap.data();
  const contactIdVal = existing.id !== undefined ? existing.id : cid;

  // Read referencing docs & verify source existence BEFORE deleting subcollections
  const sourceIdsToCheck = Array.isArray(existing.source_ids) ? existing.source_ids.map(String) : [];
  const [sourceSnaps, cmSnap, introRefSnap, incomingRelSnap] = await Promise.all([
    Promise.all(sourceIdsToCheck.map((sId) => db.collection('sources').doc(sId).get())),
    db.collection('commitments').where('owner_user_id', '==', uid).where('contact_id', '==', contactIdVal).get(),
    db.collection('contacts').where('owner_user_id', '==', uid).where('introduced_by_contact_id', '==', contactIdVal).get(),
    db.collectionGroup('relationships').where('owner_user_id', '==', uid).where('related_contact_id', '==', contactIdVal).get()
  ]);

  const ops = [];

  // Decrement ONLY existing source docs owned by this user
  sourceSnaps.forEach((sSnap) => {
    if (sSnap.exists && String(sSnap.data().owner_user_id) === uid) {
      ops.push((batch) =>
        batch.update(sSnap.ref, {
          contact_count: admin.firestore.FieldValue.increment(-1)
        })
      );
    }
  });

  // Nullify contact references & top-level name snapshot on commitments
  cmSnap.docs.forEach((d) => {
    ops.push((batch) =>
      batch.update(d.ref, {
        contact_id: null,
        first_name: null,
        last_name: null,
        company_name: null,
        contact_snapshot: null
      })
    );
  });

  // Nullify introduced_by_contact_id on referencing contacts (mirrors ON DELETE SET NULL)
  introRefSnap.docs.forEach((d) => {
    if (String(d.id) !== cid) {
      ops.push((batch) =>
        batch.update(d.ref, {
          introduced_by_contact_id: null,
          introduced_by_name: null
        })
      );
    }
  });

  // Nullify related_contact_id on incoming relationships (mirrors ON DELETE SET NULL)
  incomingRelSnap.docs.forEach((d) => {
    ops.push((batch) =>
      batch.update(d.ref, {
        related_contact_id: null,
        linked_contact_name: null
      })
    );
  });

  // Nullify references & delete subcollections concurrently after reads
  ops.push((batch) => batch.delete(contactRef));
  await Promise.all([
    deleteQueryInBatches(db, contactRef.collection('interactions')),
    deleteQueryInBatches(db, contactRef.collection('relationships')),
    deleteQueryInBatches(db, contactRef.collection('history')),
    deleteQueryInBatches(db, contactRef.collection('contact_phones')),
    deleteQueryInBatches(db, contactRef.collection('contact_emails')),
    deleteQueryInBatches(db, contactRef.collection('contact_addresses')),
    commitOpsInBatches(db, ops, 450)
  ]);
}

// =========================================================================
// INTERACTIONS
// =========================================================================

async function listInteractions(userId, limit = 500, startAfter = null) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const maxLimit = Math.max(1, Number(limit) || 500);

  let query = db
    .collectionGroup('interactions')
    .where('owner_user_id', '==', uid)
    .orderBy('occurred_at', 'desc')
    .limit(maxLimit);

  if (startAfter) {
    const cursorSnap = await db
      .collectionGroup('interactions')
      .where('owner_user_id', '==', uid)
      .where('id', '==', isNaN(Number(startAfter)) ? String(startAfter) : Number(startAfter))
      .limit(1)
      .get();
    if (!cursorSnap.empty) {
      query = query.startAfter(cursorSnap.docs[0]);
    }
  }

  const snap = await query.get();
  const rows = snap.docs.filter((d) => !isSchemaSampleDoc(d)).map(serializeDoc);
  rows.sort((a, b) => {
    const da = a.occurred_at ? parseTimeOrMax(a.occurred_at) : 0;
    const dbTime = b.occurred_at ? parseTimeOrMax(b.occurred_at) : 0;
    const safeA = da === Number.MAX_SAFE_INTEGER ? 0 : da;
    const safeB = dbTime === Number.MAX_SAFE_INTEGER ? 0 : dbTime;
    if (safeB !== safeA) return safeB - safeA;
    return Number(b.id || 0) - Number(a.id || 0);
  });

  return rows.slice(0, maxLimit);
}

async function recomputeContactLastContact(contactRef) {
  if (!contactRef) return;
  const interSnap = await contactRef.collection('interactions').get();
  let latestIso = null;
  let latestMs = -Infinity;
  interSnap.docs.forEach((d) => {
    const occ = d.data().occurred_at;
    if (!occ) return;
    const ms = new Date(occ).getTime();
    if (!isNaN(ms) && ms > latestMs) {
      latestMs = ms;
      latestIso = new Date(ms).toISOString();
    }
  });
  await contactRef.update({ last_contact: latestIso, updated_at: new Date().toISOString() });
}

async function addInteraction(userId, contactId, { interaction_type, occurred_at, subject, details, follow_up_date, follow_up_status, raw_time_expression = null }) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const cid = parseDocId(contactId);
  if (!cid) {
    const err = new Error('Invalid contact ID');
    err.statusCode = 400;
    throw err;
  }

  const occurredIso = parseIsoSafe(occurred_at, 'occurred_at');
  const followUpIso = parseIsoSafe(follow_up_date, 'follow_up_date');

  return db.runTransaction(async (tx) => {
    const contactRef = db.collection('contacts').doc(cid);
    const contactSnap = await tx.get(contactRef);
    if (!contactSnap.exists || String(contactSnap.data().owner_user_id) !== uid) {
      const err = new Error('Contact not found');
      err.statusCode = 404;
      throw err;
    }

    const contact = contactSnap.data();
    const interactionId = await nextCounterId(db, 'interactions', tx);
    const now = new Date().toISOString();
    const contactName = [contact.first_name, contact.last_name].filter(Boolean).join(' ');

    const payload = {
      id: interactionId,
      owner_user_id: uid,
      contact_id: contact.id || cid,
      contact_name: contactName,
      interaction_type: interaction_type || 'Note',
      occurred_at: occurredIso,
      raw_time_expression: raw_time_expression || null,
      subject: subject ? String(subject).trim() : null,
      details: details ? String(details).trim() : null,
      follow_up_date: followUpIso,
      follow_up_status: follow_up_status || (followUpIso ? 'pending' : 'none'),
      created_by: uid,
      updated_by: uid,
      created_at: now,
      updated_at: now
    };

    tx.set(contactRef.collection('interactions').doc(String(interactionId)), payload);

    if (occurredIso && (!contact.last_contact || new Date(occurredIso) > new Date(contact.last_contact))) {
      tx.update(contactRef, { last_contact: occurredIso, updated_at: now });
    }

    return payload;
  });
}

async function updateInteraction(userId, interactionId, fields) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const iid = String(interactionId);

  const sanitizedFields = { ...fields };
  if (Object.prototype.hasOwnProperty.call(sanitizedFields, 'occurred_at')) {
    sanitizedFields.occurred_at = parseIsoSafe(sanitizedFields.occurred_at, 'occurred_at');
  }
  if (Object.prototype.hasOwnProperty.call(sanitizedFields, 'follow_up_date')) {
    sanitizedFields.follow_up_date = parseIsoSafe(sanitizedFields.follow_up_date, 'follow_up_date');
  }

  const snap = await db
    .collectionGroup('interactions')
    .where('owner_user_id', '==', uid)
    .where('id', '==', isNaN(Number(iid)) ? iid : Number(iid))
    .limit(1)
    .get();

  if (snap.empty) {
    const err = new Error('Interaction not found');
    err.statusCode = 404;
    throw err;
  }

  const docSnap = snap.docs[0];
  await docSnap.ref.update({
    ...sanitizedFields,
    updated_by: uid,
    updated_at: new Date().toISOString()
  });

  if (Object.prototype.hasOwnProperty.call(sanitizedFields, 'occurred_at')) {
    await recomputeContactLastContact(docSnap.ref.parent.parent);
  }
}

async function deleteInteraction(userId, interactionId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const iid = String(interactionId);

  const snap = await db
    .collectionGroup('interactions')
    .where('owner_user_id', '==', uid)
    .where('id', '==', isNaN(Number(iid)) ? iid : Number(iid))
    .limit(1)
    .get();

  if (snap.empty) {
    const err = new Error('Interaction not found');
    err.statusCode = 404;
    throw err;
  }

  const docSnap = snap.docs[0];
  const parentContactRef = docSnap.ref.parent.parent;
  await docSnap.ref.delete();
  await recomputeContactLastContact(parentContactRef);
}

// =========================================================================
// RELATIONSHIPS
// =========================================================================

async function listRelationships(userId, limit = 500, startAfter = null) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const maxLimit = Math.max(1, Number(limit) || 500);

  let query = db
    .collectionGroup('relationships')
    .where('owner_user_id', '==', uid)
    .orderBy('created_at', 'desc')
    .limit(maxLimit);

  if (startAfter) {
    const cursorSnap = await db
      .collectionGroup('relationships')
      .where('owner_user_id', '==', uid)
      .where('id', '==', isNaN(Number(startAfter)) ? String(startAfter) : Number(startAfter))
      .limit(1)
      .get();
    if (!cursorSnap.empty) {
      query = query.startAfter(cursorSnap.docs[0]);
    }
  }

  const snap = await query.get();
  return snap.docs.filter((d) => !isSchemaSampleDoc(d)).map(serializeDoc).slice(0, maxLimit);
}

async function addRelationship(userId, contactId, { relationship_type, related_name, related_contact_id, notes }) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const cid = parseDocId(contactId);
  if (!cid) {
    const err = new Error('Invalid contact ID');
    err.statusCode = 400;
    throw err;
  }

  return db.runTransaction(async (tx) => {
    const contactRef = db.collection('contacts').doc(cid);
    const contactSnap = await tx.get(contactRef);
    if (!contactSnap.exists || String(contactSnap.data().owner_user_id) !== uid) {
      const err = new Error('Contact not found');
      err.statusCode = 404;
      throw err;
    }
    const contact = contactSnap.data();

    let linkedContactId = null;
    let finalRelatedName = related_name ? String(related_name).trim() : '';
    let linkedContactName = null;

    if (related_contact_id) {
      const relId = parseDocId(related_contact_id);
      if (relId === cid) {
        const err = new Error('Cannot connect a contact to itself');
        err.statusCode = 400;
        throw err;
      }
      const relSnap = await tx.get(db.collection('contacts').doc(relId));
      if (!relSnap.exists || String(relSnap.data().owner_user_id) !== uid) {
        const err = new Error('Related contact must belong to your own account');
        err.statusCode = 400;
        throw err;
      }
      const rc = relSnap.data();
      linkedContactId = rc.id || relId;
      linkedContactName = [rc.first_name, rc.last_name].filter(Boolean).join(' ');
      if (!finalRelatedName) finalRelatedName = linkedContactName;
    }

    const relDocId = await nextCounterId(db, 'relationships', tx);
    const now = new Date().toISOString();
    const contactName = [contact.first_name, contact.last_name].filter(Boolean).join(' ');

    const payload = {
      id: relDocId,
      owner_user_id: uid,
      contact_id: contact.id || cid,
      contact_name: contactName,
      related_contact_id: linkedContactId,
      linked_contact_name: linkedContactName,
      related_name: finalRelatedName,
      relationship_type: relationship_type.trim(),
      notes: notes ? notes.trim() : null,
      created_by: uid,
      updated_by: uid,
      created_at: now,
      updated_at: now
    };

    tx.set(contactRef.collection('relationships').doc(String(relDocId)), payload);
    return payload;
  });
}

async function deleteRelationship(userId, relationshipId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const rid = String(relationshipId);

  const snap = await db
    .collectionGroup('relationships')
    .where('owner_user_id', '==', uid)
    .where('id', '==', isNaN(Number(rid)) ? rid : Number(rid))
    .limit(1)
    .get();

  if (snap.empty) {
    const err = new Error('Relationship not found');
    err.statusCode = 404;
    throw err;
  }

  await snap.docs[0].ref.delete();
}

// =========================================================================
// COMMITMENTS (TO-DOS & FOLLOW-UPS)
// =========================================================================

async function listCommitments(userId, { contact_id = null, status = null, limit = null } = {}) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  if (!uid || uid === '_schema') return [];
  const normalizedStatus = status ? String(status).trim().toUpperCase() : null;

  let query = db.collection('commitments').where('owner_user_id', '==', uid);
  if (normalizedStatus) {
    query = query.where('status', '==', normalizedStatus);
  }
  if (limit && Number(limit) > 0 && !contact_id) {
    query = query.limit(Number(limit));
  }

  const snap = await query.get();
  let rows = snap.docs.filter((d) => !isSchemaSampleDoc(d)).map(serializeDoc);

  if (contact_id) {
    rows = rows.filter((cm) => String(cm.contact_id) === String(contact_id));
  }

  rows.sort((a, b) => {
    const ta = parseTimeOrMax(a.due_time);
    const tb = parseTimeOrMax(b.due_time);
    if (ta !== tb) return ta - tb;
    const ca = parseTimeOrMax(a.created_at);
    const cb = parseTimeOrMax(b.created_at);
    return (cb === Number.MAX_SAFE_INTEGER ? 0 : cb) - (ca === Number.MAX_SAFE_INTEGER ? 0 : ca);
  });

  return rows.map((r) => ({
    ...r,
    first_name: r.first_name || r.contact_snapshot?.first_name || null,
    last_name: r.last_name || r.contact_snapshot?.last_name || null,
    company_name: r.company_name || r.contact_snapshot?.company_name || null
  }));
}

async function checkDuplicateContacts(userId, { first_name, last_name, primary_email, mobile_phone, primary_phone, company_name, preloadedContacts = null } = {}) {
  const contacts = Array.isArray(preloadedContacts) ? preloadedContacts : await listAllContacts(userId);
  const fullTarget = [first_name, last_name].filter(Boolean).join(' ').trim().toLowerCase();
  const fnTarget = String(first_name || '').trim().toLowerCase();
  const emailTarget = String(primary_email || '').trim().toLowerCase();
  const phoneDigits = String(mobile_phone || primary_phone || '').replace(/\D/g, '').slice(-10);
  const companyTarget = String(company_name || '').trim().toLowerCase();

  const matches = [];
  for (const c of contacts) {
    const reasons = [];
    const cEmail = String(c.primary_email || '').trim().toLowerCase();
    const cPhone1 = String(c.mobile_phone || '').replace(/\D/g, '').slice(-10);
    const cPhone2 = String(c.primary_phone || '').replace(/\D/g, '').slice(-10);
    const cFull = [c.first_name, c.last_name].filter(Boolean).join(' ').trim().toLowerCase();
    const cFirst = String(c.first_name || '').trim().toLowerCase();
    const cComp = String(c.company_name || '').trim().toLowerCase();

    if (emailTarget && cEmail && emailTarget === cEmail) reasons.push('email_match');
    if (phoneDigits.length >= 7 && (phoneDigits === cPhone1 || phoneDigits === cPhone2)) reasons.push('phone_match');
    if (fullTarget && cFull && fullTarget === cFull) {
      reasons.push(companyTarget && cComp && companyTarget === cComp ? 'exact_name_and_company' : 'exact_name');
    } else if (fnTarget && cFirst && fnTarget === cFirst && !last_name) {
      reasons.push('first_name_match');
    }

    if (reasons.length > 0) {
      matches.push({ contact: c, reasons });
    }
  }
  return matches;
}

async function createCommitment(
  userId,
  {
    contact_id,
    type,
    title,
    details,
    description = null,
    priority = 'MEDIUM',
    due_date = null,
    due_time = null,
    status = 'OPEN',
    source_conversation_id = null,
    source_message_id = null,
    idempotency_key = null
  }
) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);

  if (idempotency_key) {
    const existingSnap = await db
      .collection('commitments')
      .where('owner_user_id', '==', uid)
      .where('idempotency_key', '==', String(idempotency_key))
      .limit(1)
      .get();
    if (!existingSnap.empty) {
      return serializeDoc(existingSnap.docs[0]);
    }
  }

  let contactSnapshot = null;
  let resolvedContactId = null;

  if (contact_id) {
    const cSnap = await db.collection('contacts').doc(String(contact_id)).get();
    if (!cSnap.exists || String(cSnap.data().owner_user_id) !== uid) {
      const err = new Error('Contact not found or unauthorized');
      err.statusCode = 404;
      throw err;
    }
    const c = cSnap.data();
    resolvedContactId = c.id || contact_id;
    contactSnapshot = {
      first_name: c.first_name || null,
      last_name: c.last_name || null,
      company_name: c.company_name || null,
      primary_phone: c.primary_phone || c.mobile_phone || null,
      primary_email: c.primary_email || null
    };
  }

  const normalizedPriority = ['LOW', 'MEDIUM', 'HIGH'].includes(String(priority || '').toUpperCase())
    ? String(priority).toUpperCase()
    : 'MEDIUM';
  const normalizedStatus = ['OPEN', 'PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(String(status || '').toUpperCase())
    ? String(status).toUpperCase()
    : 'OPEN';

  const dueIso = parseIsoSafe(due_time || due_date, 'due_time');
  const dueDateOnly = due_date ? String(due_date).slice(0, 10) : (dueIso ? dueIso.slice(0, 10) : null);
  const cmId = await nextCounterId(db, 'commitments');
  const now = new Date().toISOString();
  const docData = {
    id: cmId,
    owner_user_id: uid,
    contact_id: resolvedContactId,
    interaction_id: null,
    type: type || 'follow_up',
    title: title.trim(),
    details: details || description || null,
    description: description || details || null,
    priority: normalizedPriority,
    due_date: dueDateOnly,
    due_time: dueIso,
    status: normalizedStatus,
    source_conversation_id: source_conversation_id ? String(source_conversation_id) : null,
    source_message_id: source_message_id ? String(source_message_id) : null,
    idempotency_key: idempotency_key ? String(idempotency_key) : null,
    source_input_event_id: null,
    completion_time: normalizedStatus === 'COMPLETED' ? now : null,
    completed_at: normalizedStatus === 'COMPLETED' ? now : null,
    first_name: contactSnapshot?.first_name || null,
    last_name: contactSnapshot?.last_name || null,
    company_name: contactSnapshot?.company_name || null,
    contact_snapshot: contactSnapshot,
    created_at: now,
    updated_at: now
  };

  await db.collection('commitments').doc(String(cmId)).set(docData);
  return docData;
}

async function updateCommitment(userId, commitmentId, { status, title, details, description, priority, due_date, due_time, contact_id }) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const cmRef = db.collection('commitments').doc(String(commitmentId));
  const snap = await cmRef.get();

  if (!snap.exists || String(snap.data().owner_user_id) !== uid) {
    const err = new Error('Commitment not found');
    err.statusCode = 404;
    throw err;
  }

  const updateFields = { updated_at: new Date().toISOString() };

  if (status !== undefined) {
    const normalizedStatus = String(status).toUpperCase();
    if (!['OPEN', 'PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(normalizedStatus)) {
      const err = new Error('Invalid status. Must be OPEN, PENDING, IN_PROGRESS, COMPLETED, or CANCELLED');
      err.statusCode = 400;
      throw err;
    }
    updateFields.status = normalizedStatus;
    const doneTs = normalizedStatus === 'COMPLETED' ? new Date().toISOString() : null;
    updateFields.completion_time = doneTs;
    updateFields.completed_at = doneTs;
  }

  if (priority !== undefined) {
    const normPrio = String(priority || '').toUpperCase();
    if (['LOW', 'MEDIUM', 'HIGH'].includes(normPrio)) {
      updateFields.priority = normPrio;
    }
  }

  if (title !== undefined && title !== null) {
    if (!String(title).trim()) {
      const err = new Error('title cannot be empty');
      err.statusCode = 400;
      throw err;
    }
    updateFields.title = String(title).trim();
  }

  if (details !== undefined || description !== undefined) {
    const val = description !== undefined ? description : details;
    updateFields.details = val ? String(val).trim() : null;
    updateFields.description = val ? String(val).trim() : null;
  }

  if (due_time !== undefined || due_date !== undefined) {
    const targetDue = due_time !== undefined ? due_time : due_date;
    if (targetDue) {
      const d = new Date(targetDue);
      updateFields.due_time = !isNaN(d.getTime()) ? d.toISOString() : null;
      updateFields.due_date = due_date ? String(due_date).slice(0, 10) : (updateFields.due_time ? updateFields.due_time.slice(0, 10) : null);
    } else {
      updateFields.due_time = null;
      updateFields.due_date = null;
    }
  }

  if (contact_id !== undefined) {
    if (contact_id) {
      const cSnap = await db.collection('contacts').doc(String(contact_id)).get();
      if (!cSnap.exists || String(cSnap.data().owner_user_id) !== uid) {
        const err = new Error('Contact not found or unauthorized');
        err.statusCode = 404;
        throw err;
      }
      const c = cSnap.data();
      updateFields.contact_id = c.id || contact_id;
      updateFields.first_name = c.first_name || null;
      updateFields.last_name = c.last_name || null;
      updateFields.company_name = c.company_name || null;
      updateFields.contact_snapshot = {
        first_name: c.first_name || null,
        last_name: c.last_name || null,
        company_name: c.company_name || null,
        primary_phone: c.primary_phone || c.mobile_phone || null,
        primary_email: c.primary_email || null
      };
    } else {
      updateFields.contact_id = null;
      updateFields.first_name = null;
      updateFields.last_name = null;
      updateFields.company_name = null;
      updateFields.contact_snapshot = null;
    }
  }

  await cmRef.update(updateFields);
  return { ...serializeDoc(snap), ...updateFields };
}

async function toggleCommitmentComplete(userId, commitmentId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const cmRef = db.collection('commitments').doc(String(commitmentId));

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(cmRef);
    if (!snap.exists || isSchemaSampleDoc(snap) || String(snap.data().owner_user_id) !== uid) {
      const err = new Error('Commitment not found');
      err.statusCode = 404;
      throw err;
    }

    const existing = serializeDoc(snap);
    const newStatus = existing.status === 'COMPLETED' ? 'OPEN' : 'COMPLETED';
    const now = new Date().toISOString();
    const patch = {
      status: newStatus,
      completion_time: newStatus === 'COMPLETED' ? now : null,
      updated_at: now
    };
    tx.update(cmRef, patch);
    return { ...existing, ...patch };
  });
}

async function deleteCommitment(userId, commitmentId) {
  const db = getDb();
  const uid = normalizeOwnerId(userId);
  const cmRef = db.collection('commitments').doc(String(commitmentId));
  const snap = await cmRef.get();

  if (!snap.exists || String(snap.data().owner_user_id) !== uid) {
    const err = new Error('Commitment not found');
    err.statusCode = 404;
    throw err;
  }

  await cmRef.delete();
}

module.exports = {
  serializeDoc,
  isSchemaSampleDoc,
  parseDocId,
  parseIsoSafe,
  normalizeOwnerId,
  nextCounterId,
  readCounterState,
  allocateFromCounterState,
  allocateOneCounterId,
  writeCounterState,
  commitOpsInBatches,
  dedupeSourceNames,
  buildAlignedSourceFields,
  buildContactSearchTokens,
  contactMatchesQuery,
  deleteQueryInBatches,
  resolveSourceDocsForUser,
  getUserById,
  getUserByFirebaseUid,
  getUserByUsernameOrEmail,
  getUserByEmail,
  createUser,
  updateUserFields,
  linkUserFirebaseUid,
  createPasswordReset,
  getLatestPasswordReset,
  markPasswordResetUsed,
  updateUserPasswordHash,
  listSources,
  createSource,
  renameSource,
  deleteSource,
  listAllContacts,
  listContacts,
  getContactsBySource,
  getContactDetails,
  createContact,
  updateContact,
  deleteContact,
  checkDuplicateContacts,
  listInteractions,
  addInteraction,
  updateInteraction,
  deleteInteraction,
  listRelationships,
  addRelationship,
  deleteRelationship,
  listCommitments,
  createCommitment,
  updateCommitment,
  toggleCommitmentComplete,
  deleteCommitment
};
