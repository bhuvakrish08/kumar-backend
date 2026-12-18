/**
 * Permanent Multi-Conversation Chat History Service (Firestore)
 *
 * Structure:
 *   users/{uid}/conversations/{conversationId}
 *   users/{uid}/conversations/{conversationId}/messages/{messageId}
 *
 * Guarantees:
 * - Strict tenant isolation via Firebase Auth `uid`
 * - One document per message (never overwrites full conversation arrays)
 * - Idempotent user message persistence (`idempotencyKey`) prevents duplicates on retry
 * - Failed Gemini calls never erase user messages or corrupt prior conversation history
 * - Cursor-based pagination for chronological message loading
 */

const crypto = require('crypto');
const { getDb } = require('../../../config/firebase');
const { cleanUid } = require('../../../lib/sharedHelpers');
const { serializeDoc, isSchemaSampleDoc } = require('./firestoreService');

function conversationsCol(db, uid) {
  return db.collection('users').doc(cleanUid(uid, 'conversation operations')).collection('conversations');
}

function messagesCol(db, uid, conversationId) {
  return conversationsCol(db, uid).doc(String(conversationId)).collection('messages');
}

function makeConversationId() {
  return `conv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function makeMessageId(seq) {
  const padded = String(seq).padStart(15, '0');
  return `msg_${padded}_${crypto.randomBytes(4).toString('hex')}`;
}

async function createConversation(uid, { title = 'Global Dossier', contactId = null } = {}) {
  const db = getDb();
  const userUid = cleanUid(uid);
  const now = new Date().toISOString();
  const convId = makeConversationId();
  const docData = {
    id: convId,
    uid: userUid,
    title: String(title || 'Global Dossier').trim().slice(0, 120) || 'Global Dossier',
    contactId: contactId ? String(contactId) : null,
    lastMessage: '',
    messageCount: 0,
    archived: false,
    status: 'active',
    createdAt: now,
    updatedAt: now
  };
  await conversationsCol(db, userUid).doc(convId).set(docData);
  return docData;
}

async function getConversation(uid, conversationId) {
  if (!conversationId) return null;
  const db = getDb();
  const snap = await conversationsCol(db, uid).doc(String(conversationId)).get();
  if (!snap.exists || isSchemaSampleDoc(snap)) return null;
  const data = serializeDoc(snap);
  if (String(data.uid) !== String(cleanUid(uid))) return null;
  return data;
}

async function listConversations(uid, { search = '', includeArchived = false, limit = 40, cursor = null } = {}) {
  const db = getDb();
  const userUid = cleanUid(uid);
  const maxLimit = Math.min(Math.max(1, Number(limit) || 40), 100);
  const hasSearch = Boolean(search && String(search).trim());
  const fetchLimit = hasSearch || cursor || includeArchived ? 200 : Math.min(200, Math.max(maxLimit * 2, 60));
  const snap = await conversationsCol(db, userUid)
    .orderBy('updatedAt', 'desc')
    .limit(fetchLimit)
    .get();

  let items = snap.docs
    .filter((d) => !isSchemaSampleDoc(d))
    .map(serializeDoc)
    .filter((c) => (includeArchived ? true : !c.archived));

  if (search && String(search).trim()) {
    const q = String(search).trim().toLowerCase();
    items = items.filter((c) =>
      String(c.title || '').toLowerCase().includes(q) ||
      String(c.lastMessage || '').toLowerCase().includes(q)
    );
  }

  let startIndex = 0;
  if (cursor) {
    const idx = items.findIndex((c) => String(c.id) === String(cursor));
    if (idx >= 0) startIndex = idx + 1;
  }

  const sliced = items.slice(startIndex, startIndex + maxLimit);
  const hasMore = startIndex + maxLimit < items.length;
  return {
    conversations: sliced,
    nextCursor: hasMore && sliced.length > 0 ? sliced[sliced.length - 1].id : null,
    hasMore
  };
}

async function renameConversation(uid, conversationId, title) {
  const cleanTitle = String(title || '').trim().slice(0, 120);
  if (!cleanTitle) {
    const err = new Error('Conversation title is required');
    err.statusCode = 400;
    throw err;
  }
  const db = getDb();
  const userUid = cleanUid(uid);
  const ref = conversationsCol(db, userUid).doc(String(conversationId));
  const snap = await ref.get();
  if (!snap.exists || isSchemaSampleDoc(snap)) {
    const err = new Error('Conversation not found');
    err.statusCode = 404;
    throw err;
  }
  const now = new Date().toISOString();
  await ref.update({ title: cleanTitle, updatedAt: now });
  return { ...serializeDoc(snap), title: cleanTitle, updatedAt: now };
}

async function archiveConversation(uid, conversationId, archived = true) {
  const db = getDb();
  const userUid = cleanUid(uid);
  const ref = conversationsCol(db, userUid).doc(String(conversationId));
  const snap = await ref.get();
  if (!snap.exists || isSchemaSampleDoc(snap)) {
    const err = new Error('Conversation not found');
    err.statusCode = 404;
    throw err;
  }
  const now = new Date().toISOString();
  const patch = {
    archived: Boolean(archived),
    status: archived ? 'archived' : 'active',
    updatedAt: now
  };
  await ref.update(patch);
  return { ...serializeDoc(snap), ...patch };
}

async function listMessages(uid, conversationId, { limit = 50, cursor = null, direction = 'asc' } = {}) {
  const db = getDb();
  const userUid = cleanUid(uid);
  const conv = await getConversation(userUid, conversationId);
  if (!conv) {
    const err = new Error('Conversation not found');
    err.statusCode = 404;
    throw err;
  }

  const maxLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
  const msgCol = messagesCol(db, userUid, conversationId);
  let query = msgCol.orderBy('seq', direction === 'desc' ? 'desc' : 'asc');

  if (cursor) {
    const cursorSnap = await msgCol.doc(String(cursor)).get();
    if (cursorSnap.exists) {
      query = query.startAfter(cursorSnap);
    }
  }

  const snap = await query.limit(maxLimit + 1).get();
  const docs = snap.docs.filter((d) => !isSchemaSampleDoc(d)).map(serializeDoc);
  const page = docs.slice(0, maxLimit);
  const hasMore = docs.length > maxLimit;
  return {
    conversation: conv,
    messages: page,
    nextCursor: hasMore && page.length > 0 ? page[page.length - 1].id : null,
    hasMore
  };
}

/**
 * Atomically persists a user message BEFORE invoking Gemini.
 * Re-using the same `idempotencyKey` never inserts a duplicate user message.
 */
async function persistUserMessageIdempotent(uid, conversationId, { content, idempotencyKey, contactId = null, titleHint = null }) {
  const db = getDb();
  const userUid = cleanUid(uid);
  const cleanContent = String(content || '').trim();
  if (!cleanContent) {
    const err = new Error('Message content is required');
    err.statusCode = 400;
    throw err;
  }

  const cleanKey = String(idempotencyKey || crypto.randomUUID()).trim();
  let targetConvId = conversationId ? String(conversationId).trim() : '';

  return db.runTransaction(async (tx) => {
    let convRef;
    let convSnap = null;
    if (targetConvId) {
      convRef = conversationsCol(db, userUid).doc(targetConvId);
      convSnap = await tx.get(convRef);
    } else {
      targetConvId = makeConversationId();
      convRef = conversationsCol(db, userUid).doc(targetConvId);
    }

    const msgCol = messagesCol(db, userUid, targetConvId);
    let existingUserSnap = null;
    let existingAsstSnap = null;
    if (convSnap && convSnap.exists) {
      const idemSnap = await tx.get(
        msgCol.where('idempotencyKey', '==', cleanKey).limit(5)
      );
      const matchedUserDoc = idemSnap.docs.find((d) => (d.data()?.role || 'user') === 'user') || null;
      if (matchedUserDoc) {
        existingUserSnap = { empty: false, docs: [matchedUserDoc] };
        const asstSnap = await tx.get(
          msgCol.where('replyToMessageId', '==', matchedUserDoc.id).limit(5)
        );
        existingAsstSnap = {
          docs: asstSnap.docs.filter((d) => d.data()?.role === 'assistant')
        };
      } else {
        existingUserSnap = { empty: true, docs: [] };
      }
    }

    if (existingUserSnap && !existingUserSnap.empty) {
      const existingUserMsg = serializeDoc(existingUserSnap.docs[0]);
      const assistantMsgs = existingAsstSnap ? existingAsstSnap.docs.map(serializeDoc) : [];
      const completedAssistant = assistantMsgs.find((m) => m.status === 'completed') || null;
      return {
        conversation: serializeDoc(convSnap),
        userMessage: existingUserMsg,
        existingAssistantMessage: completedAssistant,
        isDuplicate: true
      };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const userMsgId = makeMessageId(nowMs * 10);

    let convData;
    if (!convSnap || !convSnap.exists) {
      const derivedTitle = titleHint
        ? String(titleHint).trim().slice(0, 60)
        : cleanContent.slice(0, 48) + (cleanContent.length > 48 ? '...' : '');
      convData = {
        id: targetConvId,
        uid: userUid,
        title: derivedTitle || 'Global Dossier',
        contactId: contactId ? String(contactId) : null,
        lastMessage: cleanContent.slice(0, 140),
        messageCount: 1,
        archived: false,
        status: 'active',
        createdAt: nowIso,
        updatedAt: nowIso
      };
      tx.set(convRef, convData);
    } else {
      const prev = serializeDoc(convSnap);
      const nextCount = Number(prev.messageCount || 0) + 1;
      const shouldRenameDefault = (!prev.title || prev.title === 'New Conversation' || prev.title === 'Global Dossier') && prev.messageCount === 0;
      const updatedTitle = shouldRenameDefault
        ? (cleanContent.slice(0, 48) + (cleanContent.length > 48 ? '...' : ''))
        : prev.title;
      convData = {
        ...prev,
        title: updatedTitle,
        lastMessage: cleanContent.slice(0, 140),
        messageCount: nextCount,
        updatedAt: nowIso
      };
      tx.update(convRef, {
        title: updatedTitle,
        lastMessage: convData.lastMessage,
        messageCount: nextCount,
        updatedAt: nowIso
      });
    }

    const userMsgData = {
      id: userMsgId,
      conversationId: targetConvId,
      role: 'user',
      content: cleanContent,
      status: 'persisted',
      actionMetadata: null,
      idempotencyKey: cleanKey,
      seq: nowMs * 10,
      createdAt: nowIso
    };
    tx.set(msgCol.doc(userMsgId), userMsgData);

    return {
      conversation: convData,
      userMessage: userMsgData,
      existingAssistantMessage: null,
      isDuplicate: false
    };
  });
}

async function persistAssistantResponse(
  uid,
  conversationId,
  { replyToMessageId, content, status = 'completed', actionMetadata = null, errorDetail = null, idempotencyKey = null }
) {
  const db = getDb();
  const userUid = cleanUid(uid);
  const convRef = conversationsCol(db, userUid).doc(String(conversationId));
  const msgCol = messagesCol(db, userUid, conversationId);

  return db.runTransaction(async (tx) => {
    const userMsgRef = msgCol.doc(String(replyToMessageId));
    const [convSnap, userMsgSnap, priorReplySnap] = await Promise.all([
      tx.get(convRef),
      tx.get(userMsgRef),
      tx.get(msgCol.where('replyToMessageId', '==', String(replyToMessageId)).limit(5))
    ]);
    const priorFailedDocs = priorReplySnap.docs.filter(
      (d) => d.data()?.role === 'assistant' && d.data()?.status === 'failed'
    );

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const seqVal = Math.max(nowMs * 10 + 1, (userMsgSnap.exists ? Number(userMsgSnap.data().seq || 0) : 0) + 1);
    const asstMsgId = makeMessageId(seqVal);

    if (status === 'completed') {
      priorFailedDocs.forEach((docSnap) => tx.delete(docSnap.ref));
    }

    const asstData = {
      id: asstMsgId,
      conversationId: String(conversationId),
      replyToMessageId: String(replyToMessageId),
      role: 'assistant',
      content: String(content || ''),
      status,
      actionMetadata: actionMetadata || null,
      errorDetail: errorDetail || null,
      idempotencyKey: idempotencyKey || null,
      seq: seqVal,
      createdAt: nowIso
    };
    tx.set(msgCol.doc(asstMsgId), asstData);

    if (userMsgSnap.exists) {
      tx.update(userMsgRef, {
        status: status === 'failed' ? 'failed' : 'completed',
        updatedAt: nowIso
      });
    }

    if (convSnap.exists) {
      const prev = serializeDoc(convSnap);
      const netCountDelta = status === 'completed' ? 1 - priorFailedDocs.length : 1;
      tx.update(convRef, {
        lastMessage: status === 'failed' ? prev.lastMessage : String(content || '').slice(0, 140),
        messageCount: Math.max(1, Number(prev.messageCount || 0) + netCountDelta),
        updatedAt: nowIso
      });
    }

    return asstData;
  });
}

async function updateMessageActionMetadata(uid, conversationId, messageId, actionMetadata) {
  const db = getDb();
  const ref = messagesCol(db, cleanUid(uid), String(conversationId)).doc(String(messageId));
  const snap = await ref.get();
  if (!snap.exists) return null;
  await ref.update({
    actionMetadata,
    updatedAt: new Date().toISOString()
  });
  return { ...serializeDoc(snap), actionMetadata };
}

async function searchConversationsAndMessages(uid, queryText, { contactId = null, limit = 15 } = {}) {
  const db = getDb();
  const userUid = cleanUid(uid);
  const q = String(queryText || '').trim().toLowerCase();
  const tokens = q.split(/\s+/).filter((t) => t.length >= 2);

  const convSnap = await conversationsCol(db, userUid).orderBy('updatedAt', 'desc').limit(30).get();
  const convDocs = convSnap.docs.filter((d) => !isSchemaSampleDoc(d)).map(serializeDoc);

  const matches = [];
  const CONCURRENCY = 10;
  for (let i = 0; i < convDocs.length && matches.length < limit; i += CONCURRENCY) {
    const chunk = convDocs.slice(i, i + CONCURRENCY);
    const chunkResults = await Promise.all(
      chunk.map(async (conv) => {
        if (contactId && String(conv.contactId) === String(contactId)) {
          return { conversationId: conv.id, title: conv.title, lastMessage: conv.lastMessage, updatedAt: conv.updatedAt, matchedMessages: [] };
        }
        const msgSnap = await messagesCol(db, userUid, conv.id).orderBy('seq', 'desc').limit(30).get();
        const msgDocs = msgSnap.docs.filter((d) => !isSchemaSampleDoc(d)).map(serializeDoc);
        const hitMsgs = msgDocs.filter((m) => {
          const txt = String(m.content || '').toLowerCase();
          if (!q) return true;
          if (txt.includes(q)) return true;
          return tokens.length > 0 && tokens.some((tok) => txt.includes(tok));
        });
        if (hitMsgs.length > 0 || (q && String(conv.title || '').toLowerCase().includes(q))) {
          return {
            conversationId: conv.id,
            title: conv.title,
            updatedAt: conv.updatedAt,
            matchedMessages: hitMsgs.slice(0, 5).map((m) => ({
              id: m.id,
              role: m.role,
              content: m.content,
              createdAt: m.createdAt
            }))
          };
        }
        return null;
      })
    );

    for (const item of chunkResults) {
      if (item) {
        matches.push(item);
        if (matches.length >= limit) break;
      }
    }
  }
  return matches;
}

module.exports = {
  createConversation,
  getConversation,
  listConversations,
  renameConversation,
  archiveConversation,
  listMessages,
  persistUserMessageIdempotent,
  persistAssistantResponse,
  updateMessageActionMetadata,
  searchConversationsAndMessages
};
