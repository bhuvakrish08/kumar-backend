/**
 * Master Acceptance Verification Suite (TEST 1 - TEST 11)
 *
 * Exercises the complete Dossier backend stack end-to-end over HTTP:
 *   - authRoutes (/register, /me, /profile)
 *   - profileRoutes (/profile)
 *   - aiRoutes (/chat, /action, /suggestions)
 *   - conversationRoutes (/conversations, /messages, rename, archive)
 *   - contactRoutes (/contacts, /search, /check-duplicates, /:id, /:id/interactions)
 *   - taskRoutes (/tasks, /:id, /:id/complete)
 *
 * Uses strict Firestore transaction + subcollection + index-coverage simulator
 * backed by firestore.indexes.json (without modifying production user records).
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const express = require('express');

// ---------------------------------------------------------------------------
// Strict Firestore Simulator (Supports nested subcollections, runTransaction
// reads-before-writes, numeric + string ordering, and firestore.indexes.json)
// ---------------------------------------------------------------------------
function createStrictFirestoreSim(indexesConfig) {
  const store = new Map();
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const resolveFieldValue = (existingVal, val) => {
    if (val && typeof val === 'object') {
      if (val._op === 'serverTimestamp') return new Date().toISOString();
      if (val._op === 'increment') return (typeof existingVal === 'number' ? existingVal : 0) + val.by;
    }
    if (Array.isArray(val)) return val.map((x) => resolveFieldValue(undefined, x));
    if (val && typeof val === 'object' && !(val instanceof Date)) {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (v !== undefined) out[k] = resolveFieldValue(existingVal?.[k], v);
      }
      return out;
    }
    return val;
  };

  function getParts(docPath) {
    const parts = docPath.split('/').filter(Boolean);
    return {
      colName: parts[parts.length - 2],
      id: parts[parts.length - 1],
      parentPath: parts.length > 2 ? parts.slice(0, -2).join('/') : null
    };
  }

  function makeDocRef(docPath) {
    const { id, colName, parentPath } = getParts(docPath);
    return {
      id,
      path: docPath,
      parent: {
        id: colName,
        parent: parentPath ? makeDocRef(parentPath) : null
      },
      collection: (subCol) => makeCollectionRef(`${docPath}/${subCol}`, subCol, false),
      get: async () => {
        const d = store.get(docPath);
        return {
          id,
          exists: store.has(docPath),
          ref: makeDocRef(docPath),
          data: () => (d ? clone(d) : undefined)
        };
      },
      set: async (data, opts = {}) => {
        const existing = store.get(docPath) || {};
        const resolved = resolveFieldValue(existing, data);
        store.set(docPath, opts.merge ? { ...existing, ...resolved } : resolved);
      },
      update: async (fields) => {
        if (!store.has(docPath)) {
          const err = new Error(`NOT_FOUND: ${docPath}`);
          err.code = 5;
          throw err;
        }
        const existing = store.get(docPath);
        const resolved = resolveFieldValue(existing, fields);
        store.set(docPath, { ...existing, ...resolved });
      },
      delete: async () => {
        store.delete(docPath);
      }
    };
  }

  function checkIndexCoverage(colName, isGroup, wheres, orderBys) {
    const distinctFields = new Set([
      ...wheres.map((w) => w.field),
      ...orderBys.map((o) => o.field).filter((f) => f !== '__name__')
    ]);
    if (!isGroup && distinctFields.size <= 1) return;
    if (isGroup && distinctFields.size === 1) {
      const onlyField = Array.from(distinctFields)[0];
      const hasOverride = (indexesConfig.fieldOverrides || []).some(
        (fo) => fo.collectionGroup === colName && fo.fieldPath === onlyField
      );
      if (hasOverride) return;
    }

    const scopeWanted = isGroup ? 'COLLECTION_GROUP' : 'COLLECTION';
    const matchingIndex = (indexesConfig.indexes || []).find((idx) => {
      if (idx.collectionGroup !== colName || idx.queryScope !== scopeWanted) return false;
      const fields = idx.fields || [];
      const eqFields = new Set(wheres.filter((w) => w.op === '==').map((w) => w.field));
      const arrayWhere = wheres.find((w) => w.op === 'array-contains');
      let pos = 0;
      while (pos < fields.length && eqFields.has(fields[pos].fieldPath)) {
        pos++;
      }
      if (pos < eqFields.size) return false;
      if (arrayWhere) {
        if (!fields[pos] || fields[pos].fieldPath !== arrayWhere.field || fields[pos].arrayConfig !== 'CONTAINS') return false;
        pos++;
      }
      for (const o of orderBys) {
        if (o.field === '__name__') continue;
        if (!fields[pos] || fields[pos].fieldPath !== o.field) return false;
        pos++;
      }
      return true;
    });

    if (!matchingIndex) {
      throw new Error(
        `FAILED_PRECONDITION: Missing ${scopeWanted} index for "${colName}" on [${Array.from(distinctFields).join(', ')}]`
      );
    }
  }

  function makeQuery(basePath, colName, isGroup, wheres = [], orderBys = [], limitVal = null, startAfterDoc = null) {
    const run = async () => {
      checkIndexCoverage(colName, isGroup, wheres, orderBys);
      let entries = [];
      for (const [p, data] of store.entries()) {
        const parts = p.split('/').filter(Boolean);
        if (isGroup) {
          if (parts.length >= 2 && parts[parts.length - 2] === colName) {
            entries.push({ path: p, id: parts[parts.length - 1], data });
          }
        } else {
          if (parts.slice(0, -1).join('/') === basePath) {
            entries.push({ path: p, id: parts[parts.length - 1], data });
          }
        }
      }

      entries = entries.filter(({ data }) =>
        wheres.every((w) => {
          const v = data[w.field];
          if (w.op === '==') return v === w.val;
          if (w.op === 'array-contains') return Array.isArray(v) && v.includes(w.val);
          return true;
        })
      );

      if (orderBys.length > 0) {
        entries = entries.filter(({ data }) =>
          orderBys.every((o) => o.field === '__name__' || Object.prototype.hasOwnProperty.call(data, o.field))
        );
        entries.sort((a, b) => {
          for (const o of orderBys) {
            const va = o.field === '__name__' ? a.path : a.data[o.field];
            const vb = o.field === '__name__' ? b.path : b.data[o.field];
            if (va === vb) continue;
            if (va === null || va === undefined) return o.dir === 'desc' ? 1 : -1;
            if (vb === null || vb === undefined) return o.dir === 'desc' ? -1 : 1;
            const cmp = typeof va === 'number' && typeof vb === 'number'
              ? va - vb
              : String(va).localeCompare(String(vb));
            if (cmp !== 0) return o.dir === 'desc' ? -cmp : cmp;
          }
          return a.path.localeCompare(b.path);
        });
      }

      if (startAfterDoc) {
        const idx = entries.findIndex((e) => e.path === startAfterDoc.ref.path);
        if (idx >= 0) entries = entries.slice(idx + 1);
      }

      if (limitVal !== null && limitVal !== undefined) {
        entries = entries.slice(0, limitVal);
      }

      const docs = entries.map((e) => ({
        id: e.id,
        exists: true,
        ref: makeDocRef(e.path),
        data: () => clone(e.data)
      }));

      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
        forEach: (cb) => docs.forEach(cb)
      };
    };

    return {
      where: (field, op, val) => makeQuery(basePath, colName, isGroup, [...wheres, { field, op, val }], orderBys, limitVal, startAfterDoc),
      orderBy: (field, dir = 'asc') => {
        const fName = typeof field === 'object' && field !== null ? '__name__' : field;
        return makeQuery(basePath, colName, isGroup, wheres, [...orderBys, { field: fName, dir: String(dir).toLowerCase() }], limitVal, startAfterDoc);
      },
      limit: (n) => makeQuery(basePath, colName, isGroup, wheres, orderBys, n, startAfterDoc),
      startAfter: (docSnap) => makeQuery(basePath, colName, isGroup, wheres, orderBys, limitVal, docSnap),
      get: run
    };
  }

  function makeCollectionRef(basePath, colName, isGroup) {
    const q = makeQuery(basePath, colName, isGroup);
    return {
      ...q,
      doc: (id) => makeDocRef(`${basePath}/${id || crypto.randomUUID()}`)
    };
  }

  return {
    collection: (name) => makeCollectionRef(name, name, false),
    collectionGroup: (name) => makeCollectionRef(name, name, true),
    batch: () => {
      const ops = [];
      return {
        set: (ref, data, opts) => ops.push({ type: 'set', ref, data, opts }),
        update: (ref, fields) => ops.push({ type: 'update', ref, fields }),
        delete: (ref) => ops.push({ type: 'delete', ref }),
        commit: async () => {
          if (ops.length > 500) throw new Error(`BATCH_LIMIT_EXCEEDED: ${ops.length}`);
          for (const op of ops) {
            if (op.type === 'set') await op.ref.set(op.data, op.opts);
            else if (op.type === 'update') await op.ref.update(op.fields);
            else if (op.type === 'delete') await op.ref.delete();
          }
        }
      };
    },
    runTransaction: async (fn) => {
      let hasWritten = false;
      const queued = [];
      const tx = {
        get: async (refOrQuery) => {
          if (hasWritten) {
            throw new Error('FIRESTORE_TX_VIOLATION: reads must occur before writes inside transaction');
          }
          return refOrQuery.get();
        },
        set: (ref, data, opts) => { hasWritten = true; queued.push(() => ref.set(data, opts)); },
        update: (ref, fields) => { hasWritten = true; queued.push(() => ref.update(fields)); },
        delete: (ref) => { hasWritten = true; queued.push(() => ref.delete()); }
      };
      const result = await fn(tx);
      for (const exec of queued) await exec();
      return result;
    }
  };
}

function listenAsync(app) {
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function httpRequest(server, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let parsed = data;
          try { parsed = JSON.parse(data); } catch {}
          resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runTests() {
  console.log('🚀 Running Dossier Master Acceptance Suite (TEST 1 - TEST 11)...\n');

  // Force deterministic rule-engine + simulated failure support in test harness
  process.env.DB_ENGINE = 'firestore';
  process.env.AI_PROVIDER = 'rule-engine';
  process.env.ALLOW_AI_FAILURE_SIMULATION = 'true';
  process.env.FIREBASE_CHECK_REVOKED = 'false';

  const indexesPath = path.join(__dirname, '..', '..', 'firestore.indexes.json');
  const indexesConfig = JSON.parse(fs.readFileSync(indexesPath, 'utf8'));
  const simDb = createStrictFirestoreSim(indexesConfig);

  const TOKEN_MAP = {
    'token-user-a': {
      uid: 'uid_master_a',
      email: 'alice@mastertest.dossier',
      email_verified: true,
      name: 'Alice Executive'
    },
    'token-user-b': {
      uid: 'uid_master_b',
      email: 'bob@mastertest.dossier',
      email_verified: true,
      name: 'Bob Isolated'
    }
  };

  const mockAuth = {
    verifyIdToken: async (token) => {
      const decoded = TOKEN_MAP[token];
      if (!decoded) {
        const err = new Error('Invalid token');
        err.code = 'auth/invalid-id-token';
        throw err;
      }
      return decoded;
    },
    getUser: async (uid) => ({ uid, disabled: false }),
    updateUser: async () => ({})
  };

  // Inject strict Firestore simulator & mock Firebase Auth before loading app routes
  const firebaseCfgPath = require.resolve('../config/firebase');
  const realFirebaseCfg = require(firebaseCfgPath);
  require.cache[firebaseCfgPath].exports = {
    ...realFirebaseCfg,
    getDb: () => simDb,
    getFirebaseAuth: () => mockAuth,
    getFirebaseStatus: () => ({
      configured: true,
      projectId: 'dossier-master-test',
      emulatorMode: true
    })
  };

  // Require routes after injecting mock Firebase module
  const { clearUserAuthCache } = require('../middleware/verifyFirebaseToken');
  clearUserAuthCache();

  const authRoutes = require('../routes/authRoutes');
  const profileRoutes = require('../routes/profileRoutes');
  const aiRoutes = require('../routes/aiRoutes');
  const conversationRoutes = require('../routes/conversationRoutes');
  const contactRoutes = require('../routes/contactRoutes');
  const taskRoutes = require('../routes/taskRoutes');

  const app = express();
  app.use(express.json());
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/profile', profileRoutes);
  app.use('/api/v1/ai', aiRoutes);
  app.use('/api/v1/conversations', conversationRoutes);
  app.use('/api/v1/contacts', contactRoutes);
  app.use('/api/v1/tasks', taskRoutes);

  const server = await listenAsync(app);
  const authA = { Authorization: 'Bearer token-user-a' };
  const authB = { Authorization: 'Bearer token-user-b' };

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Authentication, Profile Registration & Timezone Persistence
    // -------------------------------------------------------------------------
    const regA = await httpRequest(server, 'POST', '/api/v1/auth/register', authA, {
      full_name: 'Alice Executive',
      email: 'alice@mastertest.dossier',
      timezone: 'Asia/Kolkata'
    });
    assert.strictEqual(regA.statusCode, 201, `TEST 1 register A expected 201, got ${regA.statusCode}`);
    assert.strictEqual(regA.body.user.timezone, 'Asia/Kolkata');

    const regB = await httpRequest(server, 'POST', '/api/v1/auth/register', authB, {
      full_name: 'Bob Isolated',
      email: 'bob@mastertest.dossier',
      timezone: 'UTC'
    });
    assert.strictEqual(regB.statusCode, 201);

    const meA = await httpRequest(server, 'GET', '/api/v1/auth/me', authA);
    assert.strictEqual(meA.statusCode, 200);
    assert.strictEqual(meA.body.user.email, 'alice@mastertest.dossier');
    assert.strictEqual(meA.body.user.timezone, 'Asia/Kolkata');

    const profPatch = await httpRequest(server, 'PATCH', '/api/v1/profile', authA, {
      full_name: 'Alice Executive Updated',
      phone_region: 'IN',
      timezone: 'Asia/Kolkata'
    });
    assert.strictEqual(profPatch.statusCode, 200);
    assert.strictEqual(profPatch.body.user.full_name, 'Alice Executive Updated');
    assert.strictEqual(profPatch.body.user.phone_region, 'IN');
    console.log('  ✅ [TEST 1] Auth registration, trusted /me profile, & timezone update passed.');

    // -------------------------------------------------------------------------
    // TEST 2: Multi-Conversation Persistence (10+ messages, reload, switch, rename, archive)
    // -------------------------------------------------------------------------
    let conv1Id = null;
    for (let i = 1; i <= 10; i++) {
      const turn = await httpRequest(server, 'POST', '/api/v1/ai/chat', authA, {
        conversationId: conv1Id,
        message: `Check-in log entry #${i}`,
        idempotencyKey: `conv1_turn_${i}`
      });
      assert.strictEqual(turn.statusCode, 200, `Turn ${i} failed: ${JSON.stringify(turn.body)}`);
      if (!conv1Id) conv1Id = turn.body.conversation.id;
    }

    // 10 user messages + 10 assistant messages = 20 persisted messages
    const page1 = await httpRequest(
      server,
      'GET',
      `/api/v1/conversations/${conv1Id}/messages?limit=10&direction=desc`,
      authA
    );
    assert.strictEqual(page1.statusCode, 200);
    assert.strictEqual(page1.body.messages.length, 10);
    assert.strictEqual(page1.body.hasMore, true);

    const page2 = await httpRequest(
      server,
      'GET',
      `/api/v1/conversations/${conv1Id}/messages?limit=10&direction=desc&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
      authA
    );
    assert.strictEqual(page2.statusCode, 200);
    assert.strictEqual(page2.body.messages.length, 10);
    assert.strictEqual(page2.body.hasMore, false);

    // Create Conversation 2, rename, list, archive
    const conv2Create = await httpRequest(server, 'POST', '/api/v1/conversations', authA, {
      title: 'Summit Planning'
    });
    assert.strictEqual(conv2Create.statusCode, 201);
    const conv2Id = conv2Create.body.id;

    const renameRes = await httpRequest(server, 'PATCH', `/api/v1/conversations/${conv2Id}`, authA, {
      title: 'Bangalore Cloud Summit'
    });
    assert.strictEqual(renameRes.statusCode, 200);
    assert.strictEqual(renameRes.body.title, 'Bangalore Cloud Summit');

    const convList = await httpRequest(server, 'GET', '/api/v1/conversations?q=Bangalore', authA);
    assert.strictEqual(convList.statusCode, 200);
    assert(convList.body.conversations.some((c) => c.id === conv2Id));

    const archRes = await httpRequest(server, 'POST', `/api/v1/conversations/${conv2Id}/archive`, authA, {
      archived: true
    });
    assert.strictEqual(archRes.statusCode, 200);
    assert.strictEqual(archRes.body.archived, true);
    console.log('  ✅ [TEST 2] Multi-conversation persistence, cursor pagination (20 msgs), rename & archive passed.');

    // -------------------------------------------------------------------------
    // TEST 3: AI Creates Contact + Relationship Memory
    // -------------------------------------------------------------------------
    const aiCreateContact = await httpRequest(server, 'POST', '/api/v1/ai/chat', authA, {
      conversationId: conv1Id,
      message: 'Met Priya Nair at Google Cloud Summit in Bangalore yesterday. She leads Enterprise AI at NovaScale. Email is priya@novascale.ai.',
      idempotencyKey: 'test3_create_priya'
    });
    assert.strictEqual(aiCreateContact.statusCode, 200);
    const createdPriya = aiCreateContact.body.actionMetadata?.createdContact;
    assert(createdPriya && createdPriya.id, 'Expected AI turn to create Priya Nair contact');
    assert.strictEqual(createdPriya.first_name, 'Priya');
    assert.strictEqual(createdPriya.last_name, 'Nair');
    const priyaId = createdPriya.id;
    console.log('  ✅ [TEST 3] AI natural-language contact creation & memory storage passed.');

    // -------------------------------------------------------------------------
    // TEST 4: Manual Contact Create + Expanded Details
    // -------------------------------------------------------------------------
    const manualCreate = await httpRequest(server, 'POST', '/api/v1/contacts', authA, {
      first_name: 'Rohan',
      last_name: 'Verma',
      company_name: 'Deccan Ventures',
      job_title: 'General Partner',
      category: 'Investor',
      location: 'Mumbai',
      tags: ['Fintech', 'Series A'],
      primary_email: 'rohan@deccan.vc',
      mobile_phone: '+91 98200 11223'
    });
    assert.strictEqual(manualCreate.statusCode, 201);
    const rohanId = manualCreate.body.contact.id;

    const rohanDetail = await httpRequest(server, 'GET', `/api/v1/contacts/${rohanId}`, authA);
    assert.strictEqual(rohanDetail.statusCode, 200);
    assert.strictEqual(rohanDetail.body.contact.category, 'Investor');
    assert.strictEqual(rohanDetail.body.contact.location, 'Mumbai');
    console.log('  ✅ [TEST 4] Manual contact creation with category, location, and tags passed.');

    // -------------------------------------------------------------------------
    // TEST 5: Duplicate Guard (Pre-check API + AI Duplicate Confirmation)
    // -------------------------------------------------------------------------
    const dupCheck = await httpRequest(server, 'POST', '/api/v1/contacts/check-duplicates', authA, {
      first_name: 'Priya',
      last_name: 'Nair',
      primary_email: 'priya@novascale.ai'
    });
    assert.strictEqual(dupCheck.statusCode, 200);
    assert.strictEqual(dupCheck.body.hasDuplicates, true);
    assert(dupCheck.body.duplicates.some((d) => String(d.contact.id) === String(priyaId)));

    // Confirm duplicate update via /api/v1/ai/action does not spawn a second Priya
    const actionMerge = await httpRequest(server, 'POST', '/api/v1/ai/action', authA, {
      actionType: 'DUPLICATE_GUARD',
      targetContactId: priyaId,
      createNew: false,
      proposed: {
        first_name: 'Priya',
        last_name: 'Nair',
        personal_notes: 'Confirmed follow-up contact via duplicate guard',
        noteSummary: 'Confirmed AI Summit lead'
      },
      idempotencyKey: 'test5_merge_priya'
    });
    assert.strictEqual(actionMerge.statusCode, 200);
    assert.strictEqual(actionMerge.body.ok, true);

    const contactsAfterDup = await httpRequest(server, 'GET', '/api/v1/contacts?q=Priya', authA);
    const priyaMatches = contactsAfterDup.body.filter((c) => c.first_name === 'Priya' && c.last_name === 'Nair');
    assert.strictEqual(priyaMatches.length, 1, 'Duplicate guard must prevent creating a second Priya Nair');
    console.log('  ✅ [TEST 5] Duplicate guard detection & safe merge without duplicate records passed.');

    // -------------------------------------------------------------------------
    // TEST 6: AI Task Creation with Timezone Due Date + Contact Link
    // -------------------------------------------------------------------------
    const aiTaskRes = await httpRequest(server, 'POST', '/api/v1/ai/chat', authA, {
      conversationId: conv1Id,
      message: 'Remind me tomorrow to send the partnership deck to Priya',
      idempotencyKey: 'test6_task_priya'
    });
    assert.strictEqual(aiTaskRes.statusCode, 200);
    const createdTask = aiTaskRes.body.actionMetadata?.createdTask;
    assert(createdTask && createdTask.id, 'Expected AI turn to create linked task');
    assert.strictEqual(String(createdTask.contact_id), String(priyaId));
    assert(createdTask.due_date, 'Expected timezone-aware due_date to be populated');

    const completeTaskRes = await httpRequest(server, 'PATCH', `/api/v1/tasks/${createdTask.id}/complete`, authA);
    assert.strictEqual(completeTaskRes.statusCode, 200);
    assert.strictEqual(completeTaskRes.body.status, 'COMPLETED');
    console.log('  ✅ [TEST 6] AI timezone-aware task creation, contact linking, & completion passed.');

    // -------------------------------------------------------------------------
    // TEST 7: AI Contact Search
    // -------------------------------------------------------------------------
    const searchTurn = await httpRequest(server, 'POST', '/api/v1/ai/chat', authA, {
      conversationId: conv1Id,
      message: 'Who is at NovaScale?',
      idempotencyKey: 'test7_search'
    });
    assert.strictEqual(searchTurn.statusCode, 200);
    assert(
      String(searchTurn.body.assistantMessage.content).includes('Priya Nair'),
      `Expected Priya Nair in AI answer, got: ${searchTurn.body.assistantMessage.content}`
    );
    console.log('  ✅ [TEST 7] AI natural-language contact search passed.');

    // -------------------------------------------------------------------------
    // TEST 8: Cross-Conversation Relationship Memory
    // -------------------------------------------------------------------------
    const convFresh = await httpRequest(server, 'POST', '/api/v1/conversations', authA, {
      title: 'Fresh Thread Check'
    });
    const freshConvId = convFresh.body.id;

    const memRecallTurn = await httpRequest(server, 'POST', '/api/v1/ai/chat', authA, {
      conversationId: freshConvId,
      message: 'What do you remember about Priya?',
      idempotencyKey: 'test8_cross_conv_memory'
    });
    assert.strictEqual(memRecallTurn.statusCode, 200);
    const recallText = String(memRecallTurn.body.assistantMessage.content);
    assert(recallText.includes('Priya'), `Expected Priya memory in new thread, got: ${recallText}`);
    console.log('  ✅ [TEST 8] Cross-conversation relationship memory recall passed.');

    // -------------------------------------------------------------------------
    // TEST 9: Two-User Data Isolation
    // -------------------------------------------------------------------------
    const bContacts = await httpRequest(server, 'GET', '/api/v1/contacts', authB);
    assert.strictEqual(bContacts.statusCode, 200);
    assert.strictEqual(bContacts.body.length, 0, 'User B must see 0 contacts owned by User A');

    const bConversations = await httpRequest(server, 'GET', '/api/v1/conversations', authB);
    assert.strictEqual(bConversations.statusCode, 200);
    assert.strictEqual(bConversations.body.conversations.length, 0, 'User B must see 0 conversations of User A');

    const bTasks = await httpRequest(server, 'GET', '/api/v1/tasks', authB);
    assert.strictEqual(bTasks.statusCode, 200);
    assert.strictEqual(bTasks.body.length, 0, 'User B must see 0 tasks of User A');

    const bReadPriya = await httpRequest(server, 'GET', `/api/v1/contacts/${priyaId}`, authB);
    assert.strictEqual(bReadPriya.statusCode, 404, 'Cross-user contact lookup must return 404');

    const bReadConv = await httpRequest(server, 'GET', `/api/v1/conversations/${conv1Id}/messages`, authB);
    assert.strictEqual(bReadConv.statusCode, 404, 'Cross-user conversation access must return 404');

    const bCompleteTask = await httpRequest(server, 'PATCH', `/api/v1/tasks/${createdTask.id}/complete`, authB);
    assert.strictEqual(bCompleteTask.statusCode, 404, 'Cross-user task mutation must return 404');
    console.log('  ✅ [TEST 9] Strict two-user tenant isolation (404 across contacts, convs, tasks) passed.');

    // -------------------------------------------------------------------------
    // TEST 10: Simulated Gemini Failure Preservation & Idempotent Retry
    // -------------------------------------------------------------------------
    const retryKey = 'test10_retry_idem_key';
    const failTurn = await httpRequest(
      server,
      'POST',
      '/api/v1/ai/chat',
      { ...authA, 'x-simulate-gemini-failure': 'true' },
      {
        conversationId: freshConvId,
        message: 'Remind me tomorrow to review pitch deck with Rohan',
        idempotencyKey: retryKey
      }
    );
    assert.strictEqual(failTurn.statusCode, 503, `Expected 503 on simulated failure, got ${failTurn.statusCode}`);
    assert.strictEqual(failTurn.body.retryable, true);
    assert(failTurn.body.userMessage && failTurn.body.userMessage.id, 'User message must be persisted before AI failure');

    // Retry with identical idempotencyKey
    const retryTurn = await httpRequest(server, 'POST', '/api/v1/ai/chat', authA, {
      conversationId: freshConvId,
      message: 'Remind me tomorrow to review pitch deck with Rohan',
      idempotencyKey: retryKey
    });
    assert.strictEqual(retryTurn.statusCode, 200, `Retry failed: ${JSON.stringify(retryTurn.body)}`);
    assert(retryTurn.body.actionMetadata?.createdTask?.id, 'Retry should create task cleanly');

    // Re-send same idempotencyKey one more time to confirm zero duplicate tasks/messages
    const replayTurn = await httpRequest(server, 'POST', '/api/v1/ai/chat', authA, {
      conversationId: freshConvId,
      message: 'Remind me tomorrow to review pitch deck with Rohan',
      idempotencyKey: retryKey
    });
    assert.strictEqual(replayTurn.statusCode, 200);
    assert.strictEqual(replayTurn.body.idempotentReplay, true);

    const freshMsgs = await httpRequest(server, 'GET', `/api/v1/conversations/${freshConvId}/messages`, authA);
    const matchingUserMsgs = freshMsgs.body.messages.filter((m) => m.role === 'user' && m.idempotencyKey === retryKey);
    const matchingAsstMsgs = freshMsgs.body.messages.filter((m) => m.role === 'assistant' && m.idempotencyKey === retryKey);
    assert.strictEqual(matchingUserMsgs.length, 1, 'Retried user message must appear only once');
    assert.strictEqual(matchingAsstMsgs.length, 1, 'Prior failed assistant error bubble must be replaced by single completed reply');

    const tasksList = await httpRequest(server, 'GET', '/api/v1/tasks', authA);
    const pitchTasks = tasksList.body.filter((t) => String(t.title).toLowerCase().includes('pitch deck'));
    assert.strictEqual(pitchTasks.length, 1, 'Idempotent retry must create only 1 task');
    console.log('  ✅ [TEST 10] Simulated Gemini 503 preservation & idempotent retry (0 duplicates) passed.');

    // -------------------------------------------------------------------------
    // TEST 11: Contact Company Change Confirmation & Employment History Preservation
    // -------------------------------------------------------------------------
    const jobChangeTurn = await httpRequest(server, 'POST', '/api/v1/ai/chat', authA, {
      conversationId: conv1Id,
      message: 'Priya Nair left NovaScale and joined Vertex Labs as VP Strategy.',
      idempotencyKey: 'test11_job_change'
    });
    assert.strictEqual(jobChangeTurn.statusCode, 200);
    const jobConfirm = jobChangeTurn.body.actionMetadata?.confirmationRequired;
    assert(jobConfirm && jobConfirm.type === 'CONFIRM_CONTACT_UPDATE', 'Expected company transition confirmation prompt');

    const jobApplyRes = await httpRequest(server, 'POST', '/api/v1/ai/action', authA, {
      actionType: jobConfirm.type,
      conversationId: conv1Id,
      messageId: jobChangeTurn.body.userMessage.id,
      targetContactId: priyaId,
      proposed: jobConfirm.proposed,
      idempotencyKey: 'test11_confirm_job_change'
    });
    assert.strictEqual(jobApplyRes.statusCode, 200);
    const updatedPriya = jobApplyRes.body.updatedContact;
    assert(updatedPriya, 'Expected updatedContact after confirming company transition');
    assert.strictEqual(updatedPriya.company_name, 'Vertex Labs');
    assert.strictEqual(updatedPriya.job_title, 'VP Strategy');

    const priyaAfterRes = await httpRequest(server, 'GET', `/api/v1/contacts/${priyaId}`, authA);
    assert.strictEqual(priyaAfterRes.statusCode, 200);
    assert.strictEqual(priyaAfterRes.body.contact.company_name, 'Vertex Labs');
    const historyArr = priyaAfterRes.body.contact.history || priyaAfterRes.body.contact.employment_history || [];
    assert(
      historyArr.some((h) => String(h.company_name || h.value_payload?.company_name || '').includes('NovaScale')),
      'Expected prior company NovaScale preserved in employment history'
    );
    console.log('  ✅ [TEST 11] Contact company transition preserved employment history passed.');

    console.log('\n🎉 ALL 11/11 MASTER ACCEPTANCE TESTS PASSED CLEANLY!');
  } finally {
    server.close();
  }
}

runTests().catch((err) => {
  console.error('\n❌ Master Acceptance Test failed:', err);
  process.exit(1);
});
