/**
 * Isolated Safety Test Suite for Firebase Auth User Migration Script
 *
 * Uses purely in-memory mock Firestore and Firebase Auth adapters (zero writes
 * to production Firestore or Firebase Authentication).
 */

const assert = require('assert');
const {
  analyzeAndMigrateUsers,
  detectAuthLookupConflicts,
  sanitizeErrorMessage,
  selectValidBcryptHash
} = require('../scripts/migrate_users_to_firebase_auth');
const { linkUserFirebaseUid } = require('../src/services/firestore/firestoreService');

const VALID_BCRYPT_A = '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';
const VALID_BCRYPT_B = '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';

function createMockDb(docList) {
  const docs = docList.map((entry) => ({
    id: String(entry._docId || entry.id),
    _data: { ...entry },
    data() {
      const copy = { ...this._data };
      delete copy._docId;
      return copy;
    }
  }));

  return {
    collection(name) {
      assert.strictEqual(name, 'users');
      return {
        async get() {
          return { docs };
        }
      };
    },
    _docs: docs
  };
}

function createMockAuth(initialUsers = [], { failNextCreate = false } = {}) {
  const byUid = new Map();
  const byEmail = new Map();
  const calls = {
    importUsers: [],
    createUser: [],
    updateUser: [],
    deleteUser: []
  };

  for (const u of initialUsers) {
    const rec = { ...u, disabled: Boolean(u.disabled) };
    byUid.set(rec.uid, rec);
    if (rec.email) byEmail.set(rec.email.toLowerCase(), rec);
  }

  return {
    calls,
    _byUid: byUid,
    async getUser(uid) {
      if (byUid.has(uid)) return { ...byUid.get(uid) };
      const err = new Error('User not found');
      err.code = 'auth/user-not-found';
      throw err;
    },
    async getUserByEmail(email) {
      const lower = String(email || '').toLowerCase();
      if (byEmail.has(lower)) return { ...byEmail.get(lower) };
      const err = new Error('User not found');
      err.code = 'auth/user-not-found';
      throw err;
    },
    async importUsers(records, options) {
      calls.importUsers.push({ records, options });
      if (failNextCreate) {
        return {
          successCount: 0,
          failureCount: records.length,
          errors: [{ index: 0, error: { code: 'auth/internal-error', message: 'Simulated import fail' } }]
        };
      }
      for (const r of records) {
        const rec = { uid: r.uid, email: r.email, disabled: Boolean(r.disabled), displayName: r.displayName };
        byUid.set(rec.uid, rec);
        if (rec.email) byEmail.set(rec.email.toLowerCase(), rec);
      }
      return { successCount: records.length, failureCount: 0, errors: [] };
    },
    async createUser(record) {
      calls.createUser.push(record);
      const rec = { ...record, disabled: Boolean(record.disabled) };
      byUid.set(rec.uid, rec);
      if (rec.email) byEmail.set(rec.email.toLowerCase(), rec);
      return rec;
    },
    async updateUser(uid, updates) {
      calls.updateUser.push({ uid, updates });
      const existing = byUid.get(uid);
      if (!existing) {
        const err = new Error('Not found');
        err.code = 'auth/user-not-found';
        throw err;
      }
      const next = { ...existing, ...updates };
      byUid.set(uid, next);
      if (next.email) byEmail.set(next.email.toLowerCase(), next);
      return next;
    },
    async deleteUser(uid) {
      calls.deleteUser.push(uid);
      const existing = byUid.get(uid);
      if (existing) {
        byUid.delete(uid);
        if (existing.email) byEmail.delete(existing.email.toLowerCase());
      }
    }
  };
}

async function runTests() {
  console.log('🛡️ Starting Isolated User Migration Safety Test Suite (13 Cases)...\n');

  // Test 1: Existing UID collision (auth.getUser(targetUid) finds different email)
  {
    const db = createMockDb([
      { _docId: '101', id: 101, email: 'alice@company.com', password_hash: VALID_BCRYPT_A, role: 'owner', isActive: true }
    ]);
    const auth = createMockAuth([
      { uid: 'dossier_user_101', email: 'other_person@company.com', disabled: false }
    ]);
    const linked = [];
    const report = await analyzeAndMigrateUsers({
      execute: true,
      db,
      auth,
      linkFn: async (id, uid) => linked.push({ id, uid })
    });
    assert.strictEqual(report.duplicateOrConflictingCount, 1);
    assert.strictEqual(report.entries[0].status, 'CONFLICT_UID_COLLISION');
    assert.strictEqual(auth.calls.importUsers.length, 0, 'Must never overwrite colliding UID via importUsers');
    assert.strictEqual(linked.length, 0);
    console.log('  ✅ [1/9] Existing UID collision blocked without overwriting Auth user.');
  }

  // Test 2: Duplicate email across two Firestore docs (both flagged; neither mutated)
  {
    const db = createMockDb([
      { _docId: '201', id: 201, email: 'dup@company.com', password_hash: VALID_BCRYPT_A, role: 'owner', isActive: true },
      { _docId: '202', id: 202, email: 'DUP@company.com', password_hash: VALID_BCRYPT_A, role: 'admin', isActive: true }
    ]);
    const auth = createMockAuth([]);
    const linked = [];
    const report = await analyzeAndMigrateUsers({
      execute: true,
      db,
      auth,
      linkFn: async (id, uid) => linked.push({ id, uid })
    });
    assert.strictEqual(report.duplicateOrConflictingCount, 2);
    assert(report.entries.every((e) => e.status === 'CONFLICT_DUPLICATE_EMAIL_IN_FIRESTORE'));
    assert.strictEqual(auth.calls.importUsers.length, 0);
    assert.strictEqual(linked.length, 0);
    console.log('  ✅ [2/9] Duplicate email pre-scan blocked ALL conflicting Firestore documents.');
  }

  // Test 3: Duplicate Firebase UID across two Firestore docs
  {
    const db = createMockDb([
      { _docId: '301', id: 301, email: 'u1@company.com', firebase_uid: 'shared_uid_99', password_hash: VALID_BCRYPT_A },
      { _docId: '302', id: 302, email: 'u2@company.com', firebase_uid: 'shared_uid_99', password_hash: VALID_BCRYPT_A }
    ]);
    const auth = createMockAuth([]);
    const report = await analyzeAndMigrateUsers({ execute: true, db, auth, linkFn: async () => {} });
    assert.strictEqual(report.duplicateOrConflictingCount, 2);
    assert(report.entries.every((e) => e.status === 'CONFLICT_DUPLICATE_FIREBASE_UID_IN_FIRESTORE'));
    assert.strictEqual(auth.calls.importUsers.length, 0);
    console.log('  ✅ [3/9] Duplicate Firestore firebase_uid pre-scan flagged both conflicting docs.');
  }

  // Test 4: Disabled account handling (fail-closed disable + NEVER auto-reactivate)
  {
    const db = createMockDb([
      // Firestore disabled, Auth active -> should disable in Auth on --execute
      { _docId: '401', id: 401, email: 'fs_disabled@company.com', firebase_uid: 'uid_401', isActive: false, status: 'disabled', role: 'owner' },
      // Firestore active, Auth disabled -> must NOT auto-reactivate!
      { _docId: '402', id: 402, email: 'auth_disabled@company.com', firebase_uid: 'uid_402', isActive: true, status: 'active', role: 'owner' }
    ]);
    const auth = createMockAuth([
      { uid: 'uid_401', email: 'fs_disabled@company.com', disabled: false },
      { uid: 'uid_402', email: 'auth_disabled@company.com', disabled: true }
    ]);
    const report = await analyzeAndMigrateUsers({ execute: true, db, auth, linkFn: async () => {} });
    assert.strictEqual(report.disabledMismatchCount, 2);
    assert.strictEqual(report.manualApprovalRequiredCount, 1);
    assert.strictEqual(auth.calls.updateUser.length, 1);
    assert.deepStrictEqual(auth.calls.updateUser[0], { uid: 'uid_401', updates: { disabled: true } });
    assert.strictEqual(auth._byUid.get('uid_402').disabled, true, 'Disabled Auth user must NEVER be auto-reactivated');
    assert.strictEqual(report.entries[1].status, 'ALREADY_MAPPED_DISABLED_IN_AUTH_MANUAL_APPROVAL_REQUIRED');
    console.log('  ✅ [4/9] Disabled status fail-closed sync & no auto-reactivation verified.');
  }

  // Test 5: Firebase user created but Firestore linking failed (default preserve + explicit cleanup opt-in)
  {
    const db = createMockDb([
      { _docId: '501', id: 501, email: 'orphan@company.com', password_hash: VALID_BCRYPT_A, role: 'owner', isActive: true }
    ]);
    const authPreserve = createMockAuth([]);
    const repPreserve = await analyzeAndMigrateUsers({
      execute: true,
      cleanupNewAuthOnLinkFailure: false,
      db,
      auth: authPreserve,
      linkFn: async () => { throw new Error('Simulated Firestore 503 for orphan@company.com'); }
    });
    assert.strictEqual(repPreserve.failureCount, 1);
    assert.strictEqual(repPreserve.orphanedCount, 1);
    assert.strictEqual(repPreserve.orphanedUsers.length, 1);
    assert.strictEqual(repPreserve.cleanupOutcomes[0].cleanupAttempted, false);
    assert.strictEqual(repPreserve.cleanupOutcomes[0].outcome, 'PRESERVED_FOR_RETRY_OR_MANUAL_REVIEW');
    assert.strictEqual(authPreserve.calls.deleteUser.length, 0);
    assert(!JSON.stringify(repPreserve).includes('orphan@company.com'), 'Raw email must be sanitized from error report');

    const authCleanup = createMockAuth([]);
    const repCleanup = await analyzeAndMigrateUsers({
      execute: true,
      cleanupNewAuthOnLinkFailure: true,
      db,
      auth: authCleanup,
      linkFn: async () => { throw new Error('Simulated 409 conflict'); }
    });
    assert.strictEqual(repCleanup.orphanedCount, 0);
    assert.strictEqual(repCleanup.cleanupOutcomes[0].cleanupAttempted, true);
    assert.strictEqual(repCleanup.cleanupOutcomes[0].outcome, 'CLEANED_UP_NEW_AUTH');
    assert.strictEqual(repCleanup.entries[0].status, 'MIGRATION_ROLLED_BACK_LINK_FAILED');
    assert.strictEqual(authCleanup.calls.deleteUser.length, 1);
    console.log('  ✅ [5/9] Orphan tracking & separate cleanup outcomes verified.');
  }

  // Test 6: Retry after partial migration (existing unlinked Auth user recovered cleanly)
  {
    const db = createMockDb([
      { _docId: '601', id: 601, email: 'partial@company.com', password_hash: VALID_BCRYPT_A, role: 'admin', isActive: true }
    ]);
    const auth = createMockAuth([
      { uid: 'dossier_user_601', email: 'partial@company.com', disabled: false }
    ]);
    const linked = [];
    const report = await analyzeAndMigrateUsers({
      execute: true,
      db,
      auth,
      linkFn: async (docId, uid) => linked.push({ docId, uid })
    });
    assert.strictEqual(report.recoveredOrphanCount, 1);
    assert.strictEqual(report.successfullyMappedCount, 1);
    assert.strictEqual(report.entries[0].status, 'RECOVERED_PARTIAL_MIGRATION_LINKED');
    assert.strictEqual(report.entries[0].role, 'admin');
    assert.strictEqual(auth.calls.importUsers.length, 0, 'Retry must NOT re-import existing Auth user');
    assert.deepStrictEqual(linked, [{ docId: '601', uid: 'dossier_user_601' }]);
    console.log('  ✅ [6/9] Partial migration retry recovered & linked cleanly without overwriting Auth.');
  }

  // Test 7: Bcrypt hash selection fallback (`password` when `password_hash` invalid) & password reset case
  {
    assert.strictEqual(selectValidBcryptHash({ password_hash: 'corrupt', password: VALID_BCRYPT_B }), VALID_BCRYPT_B);
    const db = createMockDb([
      { _docId: '701', id: 701, email: 'legacy_pw@company.com', password_hash: 'legacy_md5_or_invalid', password: VALID_BCRYPT_B, role: 'owner', isActive: true },
      { _docId: '702', id: 702, email: 'no_hash@company.com', password_hash: null, password: null, role: 'owner', isActive: true }
    ]);
    const auth = createMockAuth([]);
    const linked = [];
    const report = await analyzeAndMigrateUsers({
      execute: true,
      db,
      auth,
      linkFn: async (docId, uid) => linked.push({ docId, uid })
    });
    assert.strictEqual(report.readyForBcryptImportCount, 1);
    assert.strictEqual(report.requiresPasswordResetCount, 1);
    assert.strictEqual(auth.calls.importUsers.length, 1);
    assert.strictEqual(auth.calls.importUsers[0].records[0].passwordHash.toString('utf8'), VALID_BCRYPT_B);
    assert.strictEqual(auth.calls.createUser.length, 1);
    assert.strictEqual(report.entries[0].status, 'MIGRATED_WITH_BCRYPT_HASH');
    assert.strictEqual(report.entries[1].status, 'MIGRATED_PASSWORD_RESET_REQUIRED');
    console.log('  ✅ [7/9] Valid bcrypt fallback selection & password-reset creation verified.');
  }

  // Test 8: Already-mapped users (accurate counters & email drift protection)
  {
    const db = createMockDb([
      { _docId: '801', id: 801, email: 'mapped@company.com', firebase_uid: 'dossier_user_801', password_hash: VALID_BCRYPT_A, role: 'owner', isActive: true },
      { _docId: '802', id: 802, email: 'old@company.com', firebase_uid: 'dossier_user_802', password_hash: VALID_BCRYPT_A, role: 'owner', isActive: true }
    ]);
    const auth = createMockAuth([
      { uid: 'dossier_user_801', email: 'mapped@company.com', disabled: false },
      { uid: 'dossier_user_802', email: 'changed_in_auth@company.com', disabled: false }
    ]);
    const report = await analyzeAndMigrateUsers({ execute: true, db, auth, linkFn: async () => { throw new Error('Should not link'); } });
    assert.strictEqual(report.alreadyMappedCount, 1);
    assert.strictEqual(report.duplicateOrConflictingCount, 1);
    assert.strictEqual(report.readyForBcryptImportCount, 0, 'Already-mapped users must NOT increment readyForBcryptImportCount');
    assert.strictEqual(report.entries[0].status, 'ALREADY_MAPPED');
    assert.strictEqual(report.entries[1].status, 'CONFLICT_STORED_UID_EMAIL_DRIFT');
    assert.strictEqual(auth.calls.importUsers.length, 0, 'Must never overwrite drifted Auth email');
    console.log('  ✅ [8/9] Already-mapped counters & Auth email drift protection verified.');
  }

  // Test 9: Dry-run zero mutations, role/ID preservation, and error sanitization
  {
    const docData = {
      _docId: '901',
      id: 901,
      email: 'exec@company.com',
      password_hash: VALID_BCRYPT_A,
      role: 'super_executive',
      permissions: ['all'],
      isActive: true,
      status: 'active'
    };
    const db = createMockDb([docData]);
    const auth = createMockAuth([]);
    let linkCalled = false;
    const dryReport = await analyzeAndMigrateUsers({
      execute: false,
      db,
      auth,
      linkFn: async () => { linkCalled = true; }
    });
    assert.strictEqual(dryReport.mode, 'DRY_RUN');
    assert.strictEqual(dryReport.readyForBcryptImportCount, 1);
    assert.strictEqual(dryReport.entries[0].role, 'super_executive');
    assert.strictEqual(dryReport.entries[0].appUserId, 901);
    assert.strictEqual(auth.calls.importUsers.length, 0);
    assert.strictEqual(auth.calls.createUser.length, 0);
    assert.strictEqual(linkCalled, false);

    const sanitized = sanitizeErrorMessage(
      `Failed for exec@company.com Bearer secret.jwt.token hash ${VALID_BCRYPT_A}`,
      'exec@company.com'
    );
    assert(!sanitized.includes('exec@company.com'));
    assert(!sanitized.includes('secret.jwt.token'));
    assert(!sanitized.includes(VALID_BCRYPT_A));
    console.log('  ✅ [9/13] Dry-run immutability, role/ID preservation, and error sanitization verified.');
  }

  // Test 10: Cleanup failure after Firestore linking failure (CLEANUP_FAILED_ORPHAN_REMAINS)
  {
    const db = createMockDb([
      { _docId: '1001', id: 1001, email: 'cleanupfail@company.com', password_hash: VALID_BCRYPT_A, role: 'owner', isActive: true }
    ]);
    const auth = createMockAuth([]);
    auth.deleteUser = async (uid) => {
      auth.calls.deleteUser.push(uid);
      throw new Error('Simulated delete failure for cleanupfail@company.com');
    };
    const report = await analyzeAndMigrateUsers({
      execute: true,
      cleanupNewAuthOnLinkFailure: true,
      db,
      auth,
      linkFn: async () => {
        throw new Error('Firestore link timeout for cleanupfail@company.com');
      }
    });
    assert.strictEqual(auth.calls.deleteUser.length, 1);
    assert.strictEqual(report.orphanedCount, 1);
    assert.strictEqual(report.failureCount, 1);
    assert.strictEqual(report.cleanupOutcomes.length, 1);
    assert.strictEqual(report.cleanupOutcomes[0].cleanupAttempted, true);
    assert.strictEqual(report.cleanupOutcomes[0].outcome, 'CLEANUP_FAILED_ORPHAN_REMAINS');
    assert(!report.cleanupOutcomes[0].cleanupError.includes('cleanupfail@company.com'), 'Cleanup error must sanitize email');
    assert.strictEqual(report.entries[0].status, 'ORPHANED_AUTH_CREATED_LINK_FAILED');
    assert.strictEqual(report.entries[0].cleanupOutcome, 'CLEANUP_FAILED_ORPHAN_REMAINS');
    console.log('  ✅ [10/13] Orphan cleanup failure reporting & sanitization verified.');
  }

  // Test 11: All remaining detectAuthLookupConflicts branches (unit + analyzeAndMigrateUsers integration)
  {
    // Unit checks on all 5 branches
    const c1 = detectAuthLookupConflicts({
      email: 'a@company.com',
      storedUid: 'uid_a',
      targetUid: 'dossier_user_1',
      byStoredUid: { uid: 'uid_a', email: 'a@company.com' },
      byEmail: { uid: 'uid_b', email: 'a@company.com' },
      byTargetUid: null
    });
    assert.strictEqual(c1.status, 'CONFLICT_FIREBASE_UID_AND_EMAIL_DIFFERENT_AUTH_USERS');

    const c2 = detectAuthLookupConflicts({
      email: 'a@company.com',
      storedUid: 'uid_a',
      targetUid: 'dossier_user_1',
      byStoredUid: { uid: 'uid_a', email: 'other@company.com' },
      byEmail: null,
      byTargetUid: null
    });
    assert.strictEqual(c2.status, 'CONFLICT_STORED_UID_EMAIL_DRIFT');

    const c3 = detectAuthLookupConflicts({
      email: 'a@company.com',
      storedUid: '',
      targetUid: 'dossier_user_1',
      byStoredUid: null,
      byEmail: null,
      byTargetUid: { uid: 'dossier_user_1', email: 'other@company.com' }
    });
    assert.strictEqual(c3.status, 'CONFLICT_UID_COLLISION');

    const c4 = detectAuthLookupConflicts({
      email: 'a@company.com',
      storedUid: 'uid_missing_in_auth',
      targetUid: 'dossier_user_1',
      byStoredUid: null,
      byEmail: { uid: 'uid_actual', email: 'a@company.com' },
      byTargetUid: null
    });
    assert.strictEqual(c4.status, 'CONFLICT_FIREBASE_UID_MISMATCH');

    const c5 = detectAuthLookupConflicts({
      email: 'a@company.com',
      storedUid: '',
      targetUid: 'dossier_user_1',
      byStoredUid: null,
      byEmail: { uid: 'uid_email_holder', email: 'a@company.com' },
      byTargetUid: { uid: 'dossier_user_1', email: 'a@company.com' }
    });
    assert.strictEqual(c5.status, 'CONFLICT_PLANNED_UID_AND_EMAIL_CONFLICT');

    // Through analyzeAndMigrateUsers for storedUid conflicts
    const db = createMockDb([
      { _docId: '1101', id: 1101, email: 'diff@company.com', firebase_uid: 'uid_1101', role: 'owner', isActive: true },
      { _docId: '1102', id: 1102, email: 'mismatch@company.com', firebase_uid: 'uid_stale_1102', role: 'owner', isActive: true }
    ]);
    const auth = createMockAuth([
      { uid: 'uid_1101', email: 'diff@company.com', disabled: false },
      { uid: 'uid_email_mismatch', email: 'mismatch@company.com', disabled: false }
    ]);
    // Inject split uid/email identity for 1101 so getUserByEmail returns another uid
    const origGetByEmail = auth.getUserByEmail;
    auth.getUserByEmail = async (email) => {
      if (String(email || '').toLowerCase() === 'diff@company.com') {
        return { uid: 'uid_other_email', email: 'diff@company.com', disabled: false };
      }
      return origGetByEmail(email);
    };

    const rep = await analyzeAndMigrateUsers({
      execute: true,
      db,
      auth,
      linkFn: async () => { throw new Error('Should not link on conflict'); }
    });
    assert.strictEqual(rep.duplicateOrConflictingCount, 2);
    assert.strictEqual(rep.entries[0].status, 'CONFLICT_FIREBASE_UID_AND_EMAIL_DIFFERENT_AUTH_USERS');
    assert.strictEqual(rep.entries[1].status, 'CONFLICT_FIREBASE_UID_MISMATCH');
    console.log('  ✅ [11/13] All detectAuthLookupConflicts branches verified cleanly.');
  }

  // Test 12: Unlinked disabled Auth user recovery (recovers link, never auto-reactivates)
  {
    const db = createMockDb([
      { _docId: '1201', id: 1201, email: 'unlinked_disabled@company.com', password_hash: VALID_BCRYPT_A, role: 'admin', isActive: true, status: 'active' }
    ]);
    const auth = createMockAuth([
      { uid: 'dossier_user_1201', email: 'unlinked_disabled@company.com', disabled: true }
    ]);
    const linked = [];
    const rep = await analyzeAndMigrateUsers({
      execute: true,
      db,
      auth,
      linkFn: async (docId, uid) => linked.push({ docId, uid })
    });
    assert.strictEqual(rep.recoveredOrphanCount, 1);
    assert.strictEqual(rep.successfullyMappedCount, 1);
    assert.strictEqual(rep.manualApprovalRequiredCount, 1);
    assert.strictEqual(rep.entries[0].status, 'RECOVERED_PARTIAL_MIGRATION_LINKED');
    assert.strictEqual(rep.entries[0].manualApprovalRequired, true);
    assert.strictEqual(rep.entries[0].authDisabledAction, 'DISABLED_IN_AUTH_MANUAL_APPROVAL_REQUIRED');
    assert.strictEqual(auth.calls.updateUser.length, 0, 'Must never auto-reactivate disabled Auth account during recovery');
    assert.deepStrictEqual(linked, [{ docId: '1201', uid: 'dossier_user_1201' }]);
    console.log('  ✅ [12/13] Unlinked disabled Auth account recovery without auto-reactivation verified.');
  }

  // Test 13: Direct linkUserFirebaseUid Firestore transaction tests (404, 409, idempotent, preservation)
  {
    const store = new Map([
      ['1301', { id: 1301, email: 'tx1@company.com', role: 'super_admin', permissions: ['all'], is_active: true, full_name: 'Tx User' }],
      ['1302', { id: 1302, email: 'tx2@company.com', role: 'owner', firebase_uid: 'existing_uid_1302', is_active: true }],
      ['_schema', { _isSchemaSample: true, id: 0, role: 'owner' }]
    ]);

    const mockTxDb = {
      collection(name) {
        assert.strictEqual(name, 'users');
        return {
          doc(id) {
            return { _id: String(id) };
          }
        };
      },
      async runTransaction(fn) {
        const writes = [];
        const tx = {
          async get(ref) {
            const d = store.get(ref._id);
            return d ? { exists: true, id: ref._id, data: () => ({ ...d }) } : { exists: false, id: ref._id, data: () => undefined };
          },
          update(ref, patch) {
            writes.push({ id: ref._id, patch: { ...patch } });
          }
        };
        const res = await fn(tx);
        for (const w of writes) {
          store.set(w.id, { ...store.get(w.id), ...w.patch });
        }
        return res;
      }
    };

    // Missing document -> 404
    await assert.rejects(
      () => linkUserFirebaseUid('9999', 'uid_missing', mockTxDb),
      (err) => err.statusCode === 404
    );

    // Schema sample document -> 404
    await assert.rejects(
      () => linkUserFirebaseUid('_schema', 'uid_schema', mockTxDb),
      (err) => err.statusCode === 404
    );

    // Conflicting existing firebase_uid -> 409 & preserves original record
    await assert.rejects(
      () => linkUserFirebaseUid('1302', 'different_uid_1302', mockTxDb),
      (err) => err.statusCode === 409
    );
    assert.strictEqual(store.get('1302').firebase_uid, 'existing_uid_1302');

    // First-time link -> preserves id, role, permissions, is_active, full_name
    const firstLink = await linkUserFirebaseUid(1301, 'dossier_user_1301', mockTxDb);
    assert.deepStrictEqual(firstLink, { id: 1301, firebase_uid: 'dossier_user_1301', alreadyLinked: false });
    const updatedUser = store.get('1301');
    assert.strictEqual(updatedUser.id, 1301);
    assert.strictEqual(updatedUser.role, 'super_admin');
    assert.deepStrictEqual(updatedUser.permissions, ['all']);
    assert.strictEqual(updatedUser.is_active, true);
    assert.strictEqual(updatedUser.full_name, 'Tx User');
    assert.strictEqual(updatedUser.firebase_uid, 'dossier_user_1301');

    // Idempotent second call with same firebase_uid
    const secondLink = await linkUserFirebaseUid('1301', 'dossier_user_1301', mockTxDb);
    assert.deepStrictEqual(secondLink, { id: 1301, firebase_uid: 'dossier_user_1301', alreadyLinked: true });
    console.log('  ✅ [13/13] linkUserFirebaseUid transaction (404/409/idempotent/field preservation) verified.');
  }

  console.log('\n🎉 ALL 13 USER MIGRATION & TRANSACTION SAFETY TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Migration test failure:', err);
  process.exit(1);
});
