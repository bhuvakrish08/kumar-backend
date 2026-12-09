/**
 * Phase 1 & Phase 2 Verification Suite (Strict In-Memory Firestore Simulator + Config Checks)
 *
 * NOTE: Because Firebase CLI / Java Emulator is not installed in this environment, this suite:
 *   1. Tests real Phase 1 config/env/credential logic in backend/config/firebase.js & dbEngine.js.
 *   2. Simulates Firestore STRICT constraints (reads-before-writes in runTransaction, <=500 batch limit,
 *      index verification against firestore.indexes.json, cursor pagination across 650+ docs) against
 *      the actual firestoreService.js, firestoreTellService.js, and firestoreAskService.js modules.
 * Live Cloud Firestore & Emulator pagination tests remain marked NOT VERIFIED unless run with an Emulator.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// PART A: Strict In-Memory Firestore Simulator (Enforces Read-Before-Write & 500-op Batch Limit)
// ---------------------------------------------------------------------------
function createStrictFirestoreMock(indexesConfig) {
  const store = new Map(); // path -> cloned data object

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

  function getDocPathParts(docPath) {
    const parts = docPath.split('/').filter(Boolean);
    return {
      colName: parts[parts.length - 2],
      id: parts[parts.length - 1],
      parentPath: parts.length > 2 ? parts.slice(0, -2).join('/') : null
    };
  }

  function makeDocRef(docPath) {
    const { id, parentPath } = getDocPathParts(docPath);
    return {
      id,
      path: docPath,
      parent: {
        id: getDocPathParts(docPath).colName,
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
          const err = new Error(`NOT_FOUND: No document to update: ${docPath}`);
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
    // Single-field equality or single orderBy on COLLECTION doesn't require composite index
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
      // Ensure every where field and orderBy field is covered (equality order-independent, prefix match)
      const eqFields = new Set(wheres.filter((w) => w.op === '==').map((w) => w.field));
      const arrayWhere = wheres.find((w) => w.op === 'array-contains');
      let pos = 0;
      while (pos < fields.length && (eqFields.has(fields[pos].fieldPath))) {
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

      // Firestore excludes documents missing any ordered field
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
            const cmp = String(va).localeCompare(String(vb));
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
      doc: (id) => makeDocRef(`${basePath}/${id}`)
    };
  }

  const db = {
    collection: (name) => makeCollectionRef(name, name, false),
    collectionGroup: (name) => makeCollectionRef(name, name, true),
    batch: () => {
      const ops = [];
      return {
        set: (ref, data, opts) => ops.push({ type: 'set', ref, data, opts }),
        update: (ref, fields) => ops.push({ type: 'update', ref, fields }),
        delete: (ref) => ops.push({ type: 'delete', ref }),
        commit: async () => {
          if (ops.length > 500) {
            throw new Error(`Batch exceeds Firestore 500 write limit (${ops.length} ops)`);
          }
          for (const op of ops) {
            if (op.type === 'set') await op.ref.set(op.data, op.opts);
            else if (op.type === 'update') await op.ref.update(op.fields);
            else if (op.type === 'delete') await op.ref.delete();
          }
        }
      };
    },
    runTransaction: async (fn) => {
      let writeStarted = false;
      const stagedWrites = [];
      const tx = {
        get: async (refOrQuery) => {
          if (writeStarted) {
            throw new Error('Firestore transactions require all reads to be executed before all writes.');
          }
          return refOrQuery.get();
        },
        set: (ref, data, opts = {}) => {
          writeStarted = true;
          stagedWrites.push({ type: 'set', ref, data, opts });
        },
        update: (ref, fields) => {
          writeStarted = true;
          stagedWrites.push({ type: 'update', ref, fields });
        },
        delete: (ref) => {
          writeStarted = true;
          stagedWrites.push({ type: 'delete', ref });
        }
      };
      const res = await fn(tx);
      if (stagedWrites.length > 500) {
        throw new Error(`Transaction exceeds 500 write limit (${stagedWrites.length} writes)`);
      }
      for (const op of stagedWrites) {
        if (op.type === 'set') await op.ref.set(op.data, op.opts);
        else if (op.type === 'update') await op.ref.update(op.fields);
        else if (op.type === 'delete') await op.ref.delete();
      }
      return res;
    }
  };

  return { db, store };
}

async function runTests() {
  console.log('🧪 Running Phase 1 & Phase 2 Verification Suite...\n');

  // -------------------------------------------------------------------------
  // 1. Phase 1 Tests: Firebase Config & dbEngine Credential Safety
  // -------------------------------------------------------------------------
  const firebaseConfigPath = require.resolve('../config/firebase');
  const dbEnginePath = require.resolve('../src/services/dbEngine');

  const savedEnv = {
    GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
    FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
    FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
    FIREBASE_STORAGE_EMULATOR_HOST: process.env.FIREBASE_STORAGE_EMULATOR_HOST,
    K_SERVICE: process.env.K_SERVICE,
    CLOUD_RUN_JOB: process.env.CLOUD_RUN_JOB,
    GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
    DB_ENGINE: process.env.DB_ENGINE
  };

  // Load firebase.js first so dotenv loads backend/.env before we override env vars in-memory
  delete require.cache[firebaseConfigPath];
  delete require.cache[dbEnginePath];
  const fbCfgBroken = require('../config/firebase');
  const engineBroken = require('../src/services/dbEngine');

  // Test 1a: Missing service account path must NOT report configured=true
  process.env.GOOGLE_APPLICATION_CREDENTIALS = './config/does-not-exist-999.json';
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  delete process.env.FIRESTORE_EMULATOR_HOST;
  delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
  delete process.env.K_SERVICE;
  delete process.env.CLOUD_RUN_JOB;
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.DB_ENGINE;

  assert.strictEqual(fbCfgBroken.isFirebaseConfigured(), false, 'Broken cred file must report configured=false');
  assert.strictEqual(engineBroken.getDbEngine(), 'mysql', 'Auto-detect must stay mysql when cred file missing');

  // Test 1b: Invalid JSON in FIREBASE_SERVICE_ACCOUNT_JSON must NOT report configured=true
  process.env.GOOGLE_APPLICATION_CREDENTIALS = '';
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '{invalid-json';
  assert.strictEqual(fbCfgBroken.isFirebaseConfigured(), false, 'Invalid SA JSON must report configured=false');

  // Test 1c: Cloud Run ADC (K_SERVICE set, no JSON file) must report configured=true
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  process.env.K_SERVICE = 'dossier-backend';
  assert.strictEqual(fbCfgBroken.isFirebaseConfigured(), true, 'Cloud Run ADC must report configured=true');
  assert.strictEqual(engineBroken.getDbEngine(), 'firestore', 'Cloud Run ADC auto-detect should return firestore');

  // Test 1d: Explicit unrecognized DB_ENGINE safely falls back without crash
  process.env.DB_ENGINE = 'postgres_unknown';
  assert.strictEqual(engineBroken.getDbEngine(), 'firestore');

  // Restore env
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  console.log('  ✅ [1/10] Phase 1 credential detection, invalid-file safety & dbEngine verified.');

  // -------------------------------------------------------------------------
  // 2. Setup Strict Firestore Mock for Phase 2 Service Tests
  // -------------------------------------------------------------------------
  const indexesJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'firestore.indexes.json'), 'utf8'));
  const { db, store } = createStrictFirestoreMock(indexesJson);

  delete require.cache[firebaseConfigPath];
  require.cache[firebaseConfigPath] = {
    id: firebaseConfigPath,
    filename: firebaseConfigPath,
    loaded: true,
    exports: {
      admin: {
        firestore: {
          FieldValue: {
            serverTimestamp: () => ({ _op: 'serverTimestamp' }),
            increment: (by) => ({ _op: 'increment', by })
          }
        }
      },
      getDb: () => db,
      isFirebaseConfigured: () => true
    }
  };

  const firestoreService = require('../src/services/firestore/firestoreService');
  const firestoreTellService = require('../src/services/firestore/firestoreTellService');
  const firestoreAskService = require('../src/services/firestore/firestoreAskService');

  // -------------------------------------------------------------------------
  // 3. Test: User Creation Case-Insensitive Uniqueness + updateUserFields
  // -------------------------------------------------------------------------
  const user1 = await firestoreService.createUser({
    username: 'KumarAdmin',
    email: 'Kumar@Example.com',
    password_hash: 'hash1'
  });
  await assert.rejects(
    () => firestoreService.createUser({ username: 'kumaradmin', email: 'other@example.com', password_hash: 'hash2' }),
    /already exists/
  );
  await firestoreService.updateUserFields(user1.id, { phone_region: 'IN' });
  const fetchedUser = await firestoreService.getUserById(user1.id);
  assert.strictEqual(fetchedUser.phone_region, 'IN');
  console.log('  ✅ [2/10] Transactional case-insensitive username uniqueness & updateUserFields verified.');

  // -------------------------------------------------------------------------
  // 4. Test: createContact with multiple new/existing sources & introducer
  // -------------------------------------------------------------------------
  const preSrc = await firestoreService.createSource(user1.id, 'Existing Event');
  const introContact = await firestoreService.createContact(user1.id, { first_name: 'David', last_name: 'Miller' }, ['Existing Event']);
  const multiSrcContact = await firestoreService.createContact(
    user1.id,
    { first_name: 'Alice', last_name: 'Zhao', company_name: 'Acme', introduced_by_contact_id: introContact.id },
    ['Existing Event', 'Summit 2026', 'Investor Network', 'summit 2026'] // case-variant duplicate should dedupe!
  );
  assert.strictEqual(multiSrcContact.introduced_by_name, 'David Miller');
  assert.strictEqual(multiSrcContact.source_ids.length, 3, 'Expected 3 deduplicated sources');
  assert.deepStrictEqual(multiSrcContact.source_names_array, ['Existing Event', 'Investor Network', 'Summit 2026']);
  const detailsCheck = await firestoreService.getContactDetails(user1.id, multiSrcContact.id);
  assert.strictEqual(detailsCheck.sources[0].name, 'Existing Event');
  assert.strictEqual(detailsCheck.sources[0].id, String(preSrc.id), 'Aligned source ID must match sorted source name');
  console.log('  ✅ [3/10] createContact transaction (introducer + multiple new/existing sources) verified.');

  // -------------------------------------------------------------------------
  // 5. Test: updateContact with multiple new sources, deleted old source, & snapshot sync
  // -------------------------------------------------------------------------
  const cmBeforeRename = await firestoreService.createCommitment(user1.id, {
    contact_id: multiSrcContact.id,
    type: 'follow_up',
    title: 'Call Alice',
    due_time: '2026-12-20T10:00:00.000Z'
  });
  await firestoreService.addInteraction(user1.id, multiSrcContact.id, {
    interaction_type: 'Meeting',
    occurred_at: '2026-12-01T09:00:00.000Z',
    details: 'Initial coffee'
  });
  // Simulate a missing/deleted source doc referenced on contact before update
  store.delete(`sources/${multiSrcContact.source_ids[1]}`);
  const updatedAlice = await firestoreService.updateContact(
    user1.id,
    multiSrcContact.id,
    { first_name: 'Alicia', last_name: 'Zhao', company_name: 'Acme Global' },
    ['Existing Event', 'New Source A', 'New Source B']
  );
  assert.strictEqual(updatedAlice.first_name, 'Alicia');
  assert.strictEqual(updatedAlice.source_ids.length, 3);
  const cmAfterRename = await firestoreService.listCommitments(user1.id, { contact_id: multiSrcContact.id });
  assert.strictEqual(cmAfterRename[0].first_name, 'Alicia', 'Commitment snapshot must sync on contact update');
  assert.strictEqual(cmAfterRename[0].company_name, 'Acme Global');
  console.log('  ✅ [4/10] updateContact transaction (multi new sources, missing old source guard, snapshot sync) verified.');

  // -------------------------------------------------------------------------
  // 6. Test: commitTellDossierFirestore (new + existing contact, last_contact monotonicity, excerpt)
  // -------------------------------------------------------------------------
  const ev1 = await firestoreTellService.createInputEvent(user1.id, { raw_content: 'Met Jane Doe at Fintech Expo today' });
  const cand1 = await firestoreTellService.createCandidateFactAndCompleteAnalysis(user1.id, ev1.id, {
    extraction: { polishedMemory: 'Met Jane Doe at Fintech Expo today' },
    confidenceScore: 0.9,
    conflictState: 'NONE'
  });
  const tellRes1 = await firestoreTellService.commitTellDossierFirestore(user1.id, {
    input_event_id: ev1.id,
    candidate_fact_id: cand1,
    identity_decision: 'NEW_PERSON',
    target_person_option: 'new',
    accepted_items: {
      contact_info: { name: 'Jane Doe', email: 'jane@fintech.io', phone: '+14155550177' },
      organization: { company_name: 'Fintech Co', job_title: 'VP Product' },
      sources: ['Fintech Expo', 'Warm Intro', 'fintech expo'],
      interaction: { type: 'Meeting', date: '2026-12-05T14:00:00.000Z', details: 'Met Jane Doe at Fintech Expo' },
      commitments: [{ type: 'follow_up', title: 'Send deck to Jane', due_time: '2026-12-10T10:00:00.000Z' }]
    }
  });
  assert.strictEqual(tellRes1.success, true);

  // Second Tell commit on existing contact with an OLDER date (must NOT regress last_contact!) & no name in contact_info
  const ev2 = await firestoreTellService.createInputEvent(user1.id, { raw_content: 'Saw Jane last month at Meetup' });
  const cand2 = await firestoreTellService.createCandidateFactAndCompleteAnalysis(user1.id, ev2.id, {
    extraction: { polishedMemory: 'Saw Jane last month at Meetup' },
    confidenceScore: 0.9,
    conflictState: 'NONE'
  });
  await firestoreTellService.commitTellDossierFirestore(user1.id, {
    input_event_id: ev2.id,
    candidate_fact_id: cand2,
    identity_decision: 'MATCH',
    target_person_option: 'existing',
    target_contact_id: tellRes1.contact_id,
    accepted_items: {
      contact_info: {},
      organization: { company_name: 'Fintech Global' },
      interaction: { type: 'Meeting', date: '2026-11-01T10:00:00.000Z', details: 'Older meetup' }
    }
  });
  const janeDoc = store.get(`contacts/${tellRes1.contact_id}`);
  assert.strictEqual(janeDoc.last_contact, '2026-12-05T14:00:00.000Z', 'Older interaction must not overwrite newer last_contact');
  const provDocs = Array.from(store.entries()).filter(([p]) => p.startsWith('fact_provenance/')).map(([, d]) => d);
  assert.ok(!provDocs.some((d) => String(d.source_excerpt).includes('null null')), 'Fact provenance excerpt must never contain null null');
  console.log('  ✅ [5/10] commitTellDossierFirestore transaction, last_contact ordering & provenance excerpt verified.');

  // -------------------------------------------------------------------------
  // 7. Test: Demo Reset Transaction (resetDemoDataFirestore)
  // -------------------------------------------------------------------------
  const demoUser = await firestoreService.createUser({
    username: 'dossier_demo',
    email: 'demo@dossier.test',
    password_hash: 'demoHash',
    is_demo_account: true
  });
  await firestoreService.createSource(demoUser.id, 'Stale Demo Source');
  const demoResetRes = await firestoreTellService.resetDemoDataFirestore(demoUser.id);
  assert.strictEqual(demoResetRes.success, true);
  assert.strictEqual(demoResetRes.contacts_count, 6);
  assert.strictEqual(demoResetRes.commitments_count, 3);
  const demoSourcesAfter = await firestoreService.listSources(demoUser.id);
  assert.strictEqual(demoSourcesAfter.length, 0, 'Demo reset must clean demo-owned sources');
  console.log('  ✅ [6/10] resetDemoDataFirestore transaction & cleanup verified.');

  // -------------------------------------------------------------------------
  // 8. Test: Interactions update/delete recompute last_contact & Relationships CG delete
  // -------------------------------------------------------------------------
  const inter2 = await firestoreService.addInteraction(user1.id, multiSrcContact.id, {
    interaction_type: 'Call',
    occurred_at: '2026-12-08T10:00:00.000Z',
    details: 'Follow-up call'
  });
  assert.strictEqual(store.get(`contacts/${multiSrcContact.id}`).last_contact, '2026-12-08T10:00:00.000Z');
  await firestoreService.deleteInteraction(user1.id, inter2.id);
  assert.strictEqual(store.get(`contacts/${multiSrcContact.id}`).last_contact, '2026-12-01T09:00:00.000Z', 'Deleting latest interaction must recompute last_contact');

  const rel1 = await firestoreService.addRelationship(user1.id, multiSrcContact.id, {
    relationship_type: 'Partner',
    related_contact_id: introContact.id
  });
  const relList = await firestoreService.listRelationships(user1.id, 100);
  assert.strictEqual(relList.length, 1);
  await firestoreService.deleteRelationship(user1.id, rel1.id);
  assert.strictEqual((await firestoreService.listRelationships(user1.id, 100)).length, 0);
  await assert.rejects(
    () => firestoreService.addInteraction(user1.id, multiSrcContact.id, { occurred_at: 'not-a-date' }),
    (err) => err.statusCode === 400
  );
  console.log('  ✅ [7/10] Interaction/relationship queries, indexes, last_contact recompute & date guard verified.');

  // -------------------------------------------------------------------------
  // 9. Test: Password Reset + Batch Chunking (>500 contacts on renameSource / deleteSource)
  // -------------------------------------------------------------------------
  await firestoreService.createPasswordReset({ user_id: user1.id, email: 'Kumar@Example.com', otp: '111111', expires_at: new Date(Date.now() + 60000) });
  await firestoreService.createPasswordReset({ user_id: user1.id, email: 'Kumar@Example.com', otp: '222222', expires_at: new Date(Date.now() + 60000) });
  const latestOtp = await firestoreService.getLatestPasswordReset('kumar@example.com', '222222');
  assert.strictEqual(latestOtp.used, false);

  // Seed 650 contacts for pagination & >500 batch test (User 2)
  const scaleUser = await firestoreService.createUser({ username: 'scale_user', email: 'scale@test.io', password_hash: 'hash' });
  const bulkSrc = await firestoreService.createSource(scaleUser.id, 'Bulk Tag');
  for (let i = 1; i <= 650; i++) {
    const padded = String(i).padStart(4, '0');
    const cid = String(20000 + i);
    const contactObj = {
      id: Number(cid),
      owner_user_id: String(scaleUser.id),
      first_name: `Person${padded}`,
      last_name: `Last${padded}`,
      company_name: i === 645 ? 'Quantum Unicorn Corp' : 'Bulk Org',
      source_ids: [String(bulkSrc.id)],
      source_names_array: ['Bulk Tag'],
      source_names: 'Bulk Tag',
      last_contact: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    contactObj.search_tokens = firestoreService.buildContactSearchTokens(contactObj);
    store.set(`contacts/${cid}`, contactObj);
  }

  // Test chunked renameSource & deleteSource across 650 contacts (>500 Firestore batch cap!)
  await firestoreService.renameSource(scaleUser.id, bulkSrc.id, 'Bulk Tag Renamed');
  assert.strictEqual(store.get('contacts/20645').source_names, 'Bulk Tag Renamed');
  await firestoreService.deleteSource(scaleUser.id, bulkSrc.id);
  assert.strictEqual(store.get('contacts/20645').source_ids.length, 0);
  console.log('  ✅ [8/10] Password reset query & >500-op chunked batch renameSource/deleteSource (650 docs) verified.');

  // -------------------------------------------------------------------------
  // 10. Test: >500 Contact Cursor Pagination & Untruncated Ask Dossier + Null-Name Safety
  // -------------------------------------------------------------------------
  const page1 = await firestoreService.listContacts(scaleUser.id, { limit: 300 });
  assert.strictEqual(page1.length, 300);
  const page2 = await firestoreService.listContacts(scaleUser.id, { limit: 300, startAfter: page1[page1.length - 1].id });
  assert.strictEqual(page2.length, 300);
  const page3 = await firestoreService.listContacts(scaleUser.id, { limit: 300, startAfter: page2[page2.length - 1].id });
  assert.strictEqual(page3.length, 50, 'Final cursor page across 650 docs must return remaining 50 contacts');

  // Verify Ask Dossier finds contact #645 (past the old 500 cap!) without null formatting
  const askOrg = await firestoreAskService.retrieveOrganizationContextFirestore(scaleUser.id, { organization_clues: ['Quantum Unicorn'] });
  assert.ok(askOrg && askOrg.primary_contact && askOrg.primary_contact.id === 20645, 'Ask Dossier must search past 500 contacts');

  // Verify single-name contact does not render "Marcus null"
  await firestoreService.createContact(scaleUser.id, { first_name: 'Solo', company_name: 'SoloLabs' });
  const soloRes = await firestoreAskService.retrieveOrganizationContextFirestore(scaleUser.id, { organization_clues: ['SoloLabs'] });
  assert.strictEqual(soloRes.answer, 'Contacts associated with SOLOLABS: Solo.');
  console.log('  ✅ [9/10] >500 contact Firestore cursor pagination & untruncated Ask retrieval verified.');

  // Test deleteContact clears commitment top-level names + incoming introducer ref
  await firestoreService.deleteContact(user1.id, multiSrcContact.id);
  const cmAfterDelete = await firestoreService.listCommitments(user1.id);
  assert.strictEqual(cmAfterDelete.find((c) => c.id === cmBeforeRename.id).first_name, null);
  console.log('  ✅ [10/10] deleteContact cascade cleanup verified.');

  console.log('\n🎉 ALL 10/10 PHASE 1 & PHASE 2 VERIFICATION TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('\n❌ Phase 1 & 2 Test Failed:', err);
  process.exit(1);
});
