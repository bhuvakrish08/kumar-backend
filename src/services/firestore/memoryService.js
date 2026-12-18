/**
 * Persistent AI Relationship Memory & Idempotent Action Log Service (Firestore)
 *
 * Paths:
 *   users/{uid}/memories/{memoryId}
 *   users/{uid}/ai_action_logs/{actionId}
 */

const crypto = require('crypto');
const { getDb } = require('../../../config/firebase');
const { cleanUid } = require('../../../lib/sharedHelpers');
const { serializeDoc, isSchemaSampleDoc } = require('./firestoreService');

function memoriesCol(db, uid) {
  return db.collection('users').doc(cleanUid(uid, 'memory operations')).collection('memories');
}

function actionLogsCol(db, uid) {
  return db.collection('users').doc(cleanUid(uid, 'memory operations')).collection('ai_action_logs');
}

function actionDocIdFromKey(key) {
  return crypto.createHash('sha256').update(String(key || '')).digest('hex').slice(0, 40);
}

async function saveMemory(
  uid,
  {
    contactId = null,
    contactName = null,
    category = 'note',
    summary,
    company = null,
    roleTitle = null,
    introducedBy = null,
    certainty = 'confirmed',
    sourceConversationId = null,
    sourceMessageId = null,
    occurredAt = null,
    idempotencyKey = null
  }
) {
  const cleanSummary = String(summary || '').trim();
  if (!cleanSummary) return null;

  const db = getDb();
  const userUid = cleanUid(uid);
  const col = memoriesCol(db, userUid);

  if (idempotencyKey) {
    const existing = await col.where('idempotencyKey', '==', String(idempotencyKey)).limit(1).get();
    if (!existing.empty) {
      return serializeDoc(existing.docs[0]);
    }
  }

  const now = new Date().toISOString();
  const memId = `mem_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const docData = {
    id: memId,
    uid: userUid,
    contactId: contactId ? String(contactId) : null,
    contactName: contactName ? String(contactName) : null,
    category: String(category || 'note'),
    summary: cleanSummary,
    company: company ? String(company) : null,
    roleTitle: roleTitle ? String(roleTitle) : null,
    introducedBy: introducedBy ? String(introducedBy) : null,
    certainty: certainty === 'uncertain' ? 'uncertain' : 'confirmed',
    sourceConversationId: sourceConversationId ? String(sourceConversationId) : null,
    sourceMessageId: sourceMessageId ? String(sourceMessageId) : null,
    occurredAt: occurredAt || now,
    idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
    createdAt: now,
    updatedAt: now
  };

  await col.doc(memId).set(docData);
  return docData;
}

async function listContactMemories(uid, contactId, limit = 25) {
  if (!contactId) return [];
  const db = getDb();
  const snap = await memoriesCol(db, cleanUid(uid))
    .where('contactId', '==', String(contactId))
    .limit(limit)
    .get();
  return snap.docs
    .filter((d) => !isSchemaSampleDoc(d))
    .map(serializeDoc)
    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
}

async function searchRelevantMemories(uid, { queryText = '', contactIds = [], limit = 20 } = {}) {
  const db = getDb();
  const userUid = cleanUid(uid);
  const snap = await memoriesCol(db, userUid).orderBy('createdAt', 'desc').limit(150).get();
  const allMems = snap.docs.filter((d) => !isSchemaSampleDoc(d)).map(serializeDoc);

  const q = String(queryText || '').trim().toLowerCase();
  const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
  const idSet = new Set((contactIds || []).map(String));

  const scored = allMems.map((m) => {
    let score = 0;
    if (m.contactId && idSet.has(String(m.contactId))) score += 5;
    const haystack = [
      m.summary,
      m.contactName,
      m.company,
      m.roleTitle,
      m.introducedBy,
      m.category
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (q && haystack.includes(q)) score += 6;
    for (const tok of tokens) {
      if (haystack.includes(tok)) score += 2;
    }
    return { mem: m, score };
  });

  return scored
    .filter((item) => (tokens.length > 0 || idSet.size > 0 ? item.score > 0 : true))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => item.mem);
}

async function getActionLogByIdempotencyKey(uid, idempotencyKey) {
  if (!idempotencyKey) return null;
  const db = getDb();
  const docId = actionDocIdFromKey(idempotencyKey);
  const snap = await actionLogsCol(db, cleanUid(uid)).doc(docId).get();
  if (!snap.exists || isSchemaSampleDoc(snap)) return null;
  return serializeDoc(snap);
}

async function recordActionLog(uid, {
  idempotencyKey,
  conversationId = null,
  messageId = null,
  intent = 'UNKNOWN',
  actionType = 'NONE',
  status = 'executed',
  resultRef = null,
  proposedPayload = null
}) {
  const db = getDb();
  const userUid = cleanUid(uid);
  const key = idempotencyKey ? String(idempotencyKey) : `act_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const docId = actionDocIdFromKey(key);
  const now = new Date().toISOString();
  const docData = {
    id: docId,
    uid: userUid,
    idempotencyKey: key,
    conversationId: conversationId ? String(conversationId) : null,
    messageId: messageId ? String(messageId) : null,
    intent,
    actionType,
    status,
    resultRef: resultRef || null,
    proposedPayload: proposedPayload || null,
    createdAt: now,
    updatedAt: now
  };
  await actionLogsCol(db, userUid).doc(docId).set(docData, { merge: true });
  return docData;
}

module.exports = {
  saveMemory,
  listContactMemories,
  searchRelevantMemories,
  getActionLogByIdempotencyKey,
  recordActionLog
};
