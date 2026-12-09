/**
 * Sprint 3A Verification Suite
 *
 * Tests:
 * 1. Deployment exclusion files (backend/.gcloudignore, backend/.dockerignore)
 * 2. Canonical schema reconciliation across all 11 schema targets (v1.1 ISO-8601 + scalar IDs)
 * 3. Safe idempotent _schema initialization, non-overwrite guard, and query isolation
 * 4. Runtime field parity (users.isActive, sources.updated_at, contacts first_name/last_name)
 * 5. Dual-engine setup_demo_account.js (fail-closed non-demo SECURITY REJECTION, >=10 char pw, bcryptjs, idempotency)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function createSprint3AMockDb() {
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

  function getDocParts(docPath) {
    const parts = docPath.split('/').filter(Boolean);
    return {
      colName: parts[parts.length - 2],
      id: parts[parts.length - 1],
      parentPath: parts.length > 2 ? parts.slice(0, -2).join('/') : null
    };
  }

  function makeDocRef(docPath) {
    const { id, parentPath } = getDocParts(docPath);
    return {
      id,
      path: docPath,
      parent: {
        id: getDocParts(docPath).colName,
        parent: parentPath ? makeDocRef(parentPath) : null
      },
      collection: (subCol) => makeCollectionRef(`${docPath}/${subCol}`, subCol, false),
      get: async () => ({
        id,
        exists: store.has(docPath),
        ref: makeDocRef(docPath),
        data: () => (store.has(docPath) ? clone(store.get(docPath)) : undefined)
      }),
      set: async (data, opts = {}) => {
        const existing = store.get(docPath) || {};
        const resolved = resolveFieldValue(existing, data);
        store.set(docPath, opts.merge ? { ...existing, ...resolved } : resolved);
      },
      update: async (fields) => {
        if (!store.has(docPath)) {
          throw new Error(`NOT_FOUND: ${docPath}`);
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

  function makeCollectionRef(colPath, colName, isGroup = false) {
    const state = { wheres: [], orderBys: [], limitN: null };
    const buildSnap = () => {
      let entries = [];
      for (const [docPath, data] of store.entries()) {
        const parts = docPath.split('/').filter(Boolean);
        const docColPath = parts.slice(0, -1).join('/');
        const docColName = parts[parts.length - 2];
        const match = isGroup ? docColName === colName : docColPath === colPath;
        if (match) entries.push({ docPath, id: parts[parts.length - 1], data });
      }
      for (const w of state.wheres) {
        entries = entries.filter((e) => {
          const val = e.data[w.field];
          if (w.op === '==') return val === w.value;
          if (w.op === 'array-contains') return Array.isArray(val) && val.includes(w.value);
          return true;
        });
      }
      if (state.limitN !== null) {
        entries = entries.slice(0, state.limitN);
      }
      const docs = entries.map((e) => ({
        id: e.id,
        exists: true,
        ref: makeDocRef(e.docPath),
        data: () => clone(e.data)
      }));
      return { empty: docs.length === 0, size: docs.length, docs };
    };

    const q = {
      doc: (id) => makeDocRef(`${colPath}/${id}`),
      where: (field, op, value) => {
        state.wheres.push({ field, op, value });
        return q;
      },
      orderBy: (field, dir = 'asc') => {
        state.orderBys.push({ field, dir });
        return q;
      },
      limit: (n) => {
        state.limitN = n;
        return q;
      },
      startAfter: () => q,
      get: async () => buildSnap()
    };
    return q;
  }

  const db = {
    collection: (name) => makeCollectionRef(name, name, false),
    collectionGroup: (name) => makeCollectionRef(name, name, true),
    batch: () => {
      const ops = [];
      return {
        set: (ref, data, opts) => ops.push(() => ref.set(data, opts)),
        update: (ref, fields) => ops.push(() => ref.update(fields)),
        delete: (ref) => ops.push(() => ref.delete()),
        commit: async () => {
          for (const fn of ops) await fn();
        }
      };
    },
    runTransaction: async (fn) => {
      let writeStarted = false;
      const staged = [];
      const tx = {
        get: async (refOrQuery) => {
          if (writeStarted) throw new Error('Firestore tx read after write');
          return refOrQuery.get();
        },
        set: (ref, data, opts = {}) => {
          writeStarted = true;
          staged.push(() => ref.set(data, opts));
        },
        update: (ref, fields) => {
          writeStarted = true;
          staged.push(() => ref.update(fields));
        },
        delete: (ref) => {
          writeStarted = true;
          staged.push(() => ref.delete());
        }
      };
      const res = await fn(tx);
      for (const s of staged) await s();
      return res;
    }
  };

  return { db, store };
}

async function runTests() {
  console.log('🧪 Running Sprint 3A Verification Suite...\n');
  const backendDir = path.join(__dirname, '..');

  // -------------------------------------------------------------------------
  // TEST 1: Deployment Exclusion Files (.gcloudignore & .dockerignore)
  // -------------------------------------------------------------------------
  for (const fileName of ['.gcloudignore', '.dockerignore']) {
    const fullPath = path.join(backendDir, fileName);
    assert(fs.existsSync(fullPath), `${fileName} is missing`);
    const lines = fs
      .readFileSync(fullPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));

    for (const required of ['.env', '.env.*', 'serviceAccountKey.json', 'config/serviceAccount*.json', '*.pem', '*.key', 'node_modules/', 'uploads/']) {
      assert(lines.includes(required), `${fileName} must exclude "${required}"`);
    }
  }
  console.log('  ✅ [1/6] Deployment exclusions (.gcloudignore & .dockerignore) verified.');

  // -------------------------------------------------------------------------
  // TEST 2: Canonical Schema Contract (v1.1 ISO-8601 + Scalar IDs)
  // -------------------------------------------------------------------------
  const { listExpectedDocumentTargets } = require('../schemas');
  const { db, store } = createSprint3AMockDb();
  const targets = listExpectedDocumentTargets(db);
  assert.strictEqual(targets.length, 11, `Expected 11 schema targets, got ${targets.length}`);

  for (const target of targets) {
    const doc = target.schema.buildSampleDocument({});
    assert.strictEqual(doc._isSchemaSample, true, `${target.path} missing _isSchemaSample`);
    assert.strictEqual(doc._schemaSystem, 'dossier-firebase-init', `${target.path} missing _schemaSystem`);
    assert.strictEqual(doc._schemaVersion, '1.1', `${target.path} expected _schemaVersion 1.1`);
    assert.strictEqual(doc.createdAt, undefined, `${target.path} should not contain camelCase createdAt`);
    assert.strictEqual(doc.updatedAt, undefined, `${target.path} should not contain camelCase updatedAt`);

    for (const [k, v] of Object.entries(doc)) {
      assert(!k.endsWith('Ref') && !k.endsWith('Refs'), `${target.path} must not use DocumentReference field "${k}"`);
      if (['created_at', 'updated_at', 'occurred_at', 'due_time', 'capture_time', 'valid_from', 'confirmation_time', 'expires_at', 'last_contact'].includes(k)) {
        assert(typeof v === 'string' && ISO_8601_RE.test(v), `${target.path}.${k} must be ISO-8601 string, got ${typeof v}`);
      }
    }
  }

  const usersSample = targets.find((t) => t.path === 'users/_schema').schema.buildSampleDocument({});
  assert.strictEqual(usersSample.isActive, true, 'users schema must include isActive: true');

  const sourcesSample = targets.find((t) => t.path === 'sources/_schema').schema.buildSampleDocument({});
  assert(sourcesSample.updated_at, 'sources schema must include updated_at');

  const contactSample = targets.find((t) => t.path === 'contacts/_schema').schema.buildSampleDocument({});
  assert.strictEqual(contactSample.phones, undefined, 'contacts schema must align to flat canonical phone fields');
  assert.strictEqual(contactSample.emails, undefined, 'contacts schema must align to flat canonical email fields');
  assert.strictEqual(contactSample.addresses, undefined, 'contacts schema must align to flat canonical address fields');
  assert(typeof contactSample.first_name === 'string' && 'last_name' in contactSample, 'contacts schema must include explicit first_name & last_name');

  const commitmentSample = targets.find((t) => t.path === 'commitments/_schema').schema.buildSampleDocument({});
  assert('first_name' in commitmentSample && 'last_name' in commitmentSample && 'company_name' in commitmentSample, 'commitments schema must include top-level snapshot fields');
  assert(commitmentSample.contact_snapshot && 'primary_phone' in commitmentSample.contact_snapshot && 'primary_email' in commitmentSample.contact_snapshot, 'commitments contact_snapshot must include primary_phone & primary_email');

  const relSample = targets.find((t) => t.path === 'contacts/_schema/relationships/_schema').schema.buildSampleDocument({});
  assert('linked_contact_name' in relSample, 'relationships schema must include linked_contact_name');
  console.log('  ✅ [2/6] Canonical Firestore schema templates (11/11 v1.1 contracts) verified.');

  // -------------------------------------------------------------------------
  // Inject Strict Mock into config/firebase & Load Real Runtime/Init Modules
  // -------------------------------------------------------------------------
  const firebaseCfgPath = require.resolve('../config/firebase');
  require(firebaseCfgPath);
  const fakeAdmin = {
    firestore: {
      Timestamp: { now: () => new Date(), fromDate: (d) => d },
      FieldValue: { increment: (by) => ({ _op: 'increment', by }), serverTimestamp: () => ({ _op: 'serverTimestamp' }) }
    }
  };
  require.cache[firebaseCfgPath].exports = {
    initFirebase: () => ({ admin: fakeAdmin, db }),
    getDb: () => db,
    getProjectId: () => 'dossier-mock-3a',
    isFirebaseConfigured: () => true,
    isEmulatorConfigured: () => true,
    getFirebaseStatus: () => ({ configured: true, emulatorMode: true, projectId: 'dossier-mock-3a' }),
    admin: fakeAdmin
  };

  for (const mod of [
    '../src/services/firestore/firestoreService',
    '../src/services/firestore/firestoreTellService',
    '../scripts/initializeDatabase',
    '../scripts/checkDatabase',
    '../scripts/setup_demo_account'
  ]) {
    delete require.cache[require.resolve(mod)];
  }

  const { initializeDatabase } = require('../scripts/initializeDatabase');
  const { checkDatabase } = require('../scripts/checkDatabase');
  const firestoreService = require('../src/services/firestore/firestoreService');
  const firestoreTellService = require('../src/services/firestore/firestoreTellService');
  const { setupDemoAccount } = require('../scripts/setup_demo_account');

  // -------------------------------------------------------------------------
  // TEST 3: Safe & Idempotent _schema Init + Non-Overwrite Protection
  // -------------------------------------------------------------------------
  // Simulate an existing real doc colliding with users/_schema without schema markers
  await db.collection('users').doc('_schema').set({ id: '_schema', username: 'real_protected_user' });
  const initPass1 = await initializeDatabase({ dryRun: false });
  assert.strictEqual(initPass1.skippedProtected, 1, 'Initializer must refuse overwriting non-sample document');
  assert.strictEqual(initPass1.createdCount, 10, 'Other 10 missing schema docs must be created');
  assert.strictEqual((await db.collection('users').doc('_schema').get()).data().username, 'real_protected_user', 'Real doc must stay untouched');

  // Remove synthetic blocker, initialize cleanly, then verify idempotency on repeat run
  await db.collection('users').doc('_schema').delete();
  const initPass2 = await initializeDatabase({ dryRun: false });
  assert.strictEqual(initPass2.createdCount, 1, 'Missing users/_schema created');
  assert.strictEqual(initPass2.unchangedCount, 10, 'Existing v1.1 schema docs untouched');

  const initPass3 = await initializeDatabase({ dryRun: false });
  assert.strictEqual(initPass3.createdCount, 0);
  assert.strictEqual(initPass3.updatedCount, 0);
  assert.strictEqual(initPass3.unchangedCount, 11, 'Repeat run must be 100% idempotent');

  const checkRes = await checkDatabase();
  assert.strictEqual(checkRes.verified, true);
  assert.strictEqual(checkRes.totalTargets, 11);
  console.log('  ✅ [3/6] Safe idempotent _schema initialization & overwrite protection verified.');

  // -------------------------------------------------------------------------
  // TEST 4: Query Isolation (List/User Queries Never Return _schema Docs)
  // -------------------------------------------------------------------------
  assert.strictEqual(await firestoreService.getUserByUsernameOrEmail('sample_user'), null, 'getUserByUsernameOrEmail must exclude _schema user');
  assert.strictEqual(await firestoreService.getUserByEmail('sample@example.com'), null, 'getUserByEmail must exclude _schema user');
  assert.strictEqual(await firestoreService.getUserById('_schema'), null, 'getUserById must exclude _schema user');
  assert.strictEqual((await firestoreService.listSources('_schema')).length, 0, 'listSources must exclude _schema');
  assert.strictEqual((await firestoreService.listAllContacts('_schema')).length, 0, 'listAllContacts must exclude _schema');
  assert.strictEqual((await firestoreService.listContacts('_schema', { limit: 10 })).length, 0, 'listContacts must exclude _schema');
  assert.strictEqual(await firestoreService.getContactDetails('_schema', '_schema'), null, 'getContactDetails must exclude _schema');
  assert.strictEqual((await firestoreService.listInteractions('_schema')).length, 0, 'listInteractions must exclude _schema');
  assert.strictEqual((await firestoreService.listRelationships('_schema')).length, 0, 'listRelationships must exclude _schema');
  assert.strictEqual((await firestoreService.listCommitments('_schema')).length, 0, 'listCommitments must exclude _schema');
  console.log('  ✅ [4/6] Schema document isolation across user lookups & list queries verified.');

  // -------------------------------------------------------------------------
  // TEST 5: Runtime Field Parity (isActive, sources.updated_at, contact names)
  // -------------------------------------------------------------------------
  const uReal = await firestoreService.createUser({
    username: 'sprint3a_owner',
    email: 'owner3a@example.com',
    password_hash: 'hashed_pw'
  });
  assert.strictEqual(uReal.isActive, true, 'createUser must default isActive: true');

  const srcCreated = await firestoreService.createSource(uReal.id, 'Founder Summit');
  const srcSnap = await db.collection('sources').doc(String(srcCreated.id)).get();
  assert(ISO_8601_RE.test(srcSnap.data().updated_at), 'createSource must write ISO updated_at');

  const cCreated = await firestoreService.createContact(uReal.id, { first_name: 'Alice' }, ['Founder Summit', 'Batch Tag']);
  assert.strictEqual(cCreated.first_name, 'Alice');
  assert.strictEqual(cCreated.last_name, null);
  console.log('  ✅ [5/6] Runtime field parity (isActive, sources.updated_at, contact keys) verified.');

  // -------------------------------------------------------------------------
  // TEST 6: Dual-Engine setup_demo_account.js in Firestore
  // -------------------------------------------------------------------------
  const prevEngine = process.env.DB_ENGINE;
  const prevDemoPw = process.env.DEMO_USER_PASSWORD;
  process.env.DB_ENGINE = 'firestore';

  // 6a. Missing DEMO_USER_PASSWORD must fail cleanly
  delete process.env.DEMO_USER_PASSWORD;
  await assert.rejects(() => setupDemoAccount(), /DEMO_USER_PASSWORD environment variable required/);

  // 6b. Too short (<10 chars) must fail
  process.env.DEMO_USER_PASSWORD = 'short123';
  await assert.rejects(() => setupDemoAccount(), /too short/);

  // 6c. Valid >=10 char password creates dossier_demo with is_demo_account=true & role='demo'
  process.env.DEMO_USER_PASSWORD = 'DemoPassword3A!';
  const demoId1 = await setupDemoAccount();
  const demoDoc1 = await firestoreService.getUserByUsernameOrEmail('dossier_demo');
  assert.strictEqual(demoDoc1.id, demoId1);
  assert.strictEqual(demoDoc1.is_demo_account, true);
  assert.strictEqual(demoDoc1.role, 'demo');
  assert.strictEqual(demoDoc1.isActive, true);
  assert(bcrypt.compareSync('DemoPassword3A!', demoDoc1.password), 'Demo password must be bcrypt-hashed');

  // 6d. Idempotent repeat call keeps same user ID, same password hash, and single user doc
  const hashBefore = demoDoc1.password;
  const demoId2 = await setupDemoAccount();
  assert.strictEqual(demoId2, demoId1, 'Idempotent repeat provisioning must return same ID');
  const demoDoc2 = await firestoreService.getUserByUsernameOrEmail('dossier_demo');
  assert.strictEqual(demoDoc2.password, hashBefore, 'Idempotent call with same password must not churn hash');
  assert.strictEqual(Array.from(store.keys()).filter((k) => k.startsWith('users/') && k !== 'users/_schema').length, 2);

  // 6e. Fail-closed SECURITY REJECTION if existing dossier_demo is non-demo
  await db.collection('users').doc(String(demoId1)).update({ is_demo_account: false, role: 'owner' });
  process.env.DEMO_USER_PASSWORD = 'AttemptOverwrite999!';
  await assert.rejects(() => setupDemoAccount(), /SECURITY REJECTION/);
  const postRejectDoc = await firestoreService.getUserById(demoId1);
  assert.strictEqual(postRejectDoc.is_demo_account, false, 'Non-demo flag must never be altered');
  assert.strictEqual(postRejectDoc.role, 'owner', 'Non-demo role must never be altered');
  assert.strictEqual(postRejectDoc.password, hashBefore, 'Non-demo password must never be overwritten');

  // Also ensure resetDemoDataFirestore preserves _schema docs and populates contact_snapshot phones/emails
  await db.collection('users').doc(String(demoId1)).update({ is_demo_account: true, role: 'demo' });
  await firestoreTellService.resetDemoDataFirestore(demoId1);
  assert((await db.collection('contacts').doc('_schema').get()).exists, 'contacts/_schema must survive demo reset');
  const demoCms = await firestoreService.listCommitments(demoId1);
  assert.strictEqual(demoCms.length, 3);
  assert(demoCms[0].contact_snapshot && 'primary_phone' in demoCms[0].contact_snapshot, 'Demo commitment snapshot must include primary_phone');

  if (prevEngine !== undefined) process.env.DB_ENGINE = prevEngine;
  else delete process.env.DB_ENGINE;
  if (prevDemoPw !== undefined) process.env.DEMO_USER_PASSWORD = prevDemoPw;
  else delete process.env.DEMO_USER_PASSWORD;

  console.log('  ✅ [6/6] Dual-engine setup_demo_account.js (fail-closed, bcrypt, idempotent) verified.');
  console.log('\n🎉 ALL 6/6 SPRINT 3A VERIFICATION TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('\n❌ Sprint 3A Test Failed:', err);
  process.exit(1);
});
