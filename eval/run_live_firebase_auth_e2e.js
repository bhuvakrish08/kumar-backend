/**
 * Isolated End-to-End Firebase Authentication Integration Verification
 *
 * Exercises REAL Firebase Authentication (Admin SDK + Identity Toolkit REST API),
 * REAL Cloud Firestore (dossier-293fc), and REAL Express server.js middleware/routes
 * using a strictly isolated synthetic test account that is deleted in `finally`.
 *
 * SAFETY GUARDRAILS:
 * - Zero interaction with real users (e.g., 10012 / 10013) or real CRM data.
 * - Requires explicit `--execute-isolated` CLI flag to run mutations.
 * - Cleans up synthetic Firebase Auth user and Firestore document unconditionally.
 * - Never prints API keys, passwords, bcrypt hashes, or Firebase ID tokens.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const assert = require('assert');
const bcrypt = require('bcryptjs');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const { getDb, getFirebaseAuth } = require('../config/firebase');
const { linkUserFirebaseUid } = require('../src/services/firestore/firestoreService');
const { invalidateUserAuthCache } = require('../middleware/verifyFirebaseToken');
const { selectValidBcryptHash } = require('../scripts/migrate_users_to_firebase_auth');

function loadFrontendWebApiKey() {
  if (process.env.NEXT_PUBLIC_FIREBASE_API_KEY) {
    return String(process.env.NEXT_PUBLIC_FIREBASE_API_KEY).trim();
  }
  const envPath = path.resolve(__dirname, '../../frontend/.env');
  if (!fs.existsSync(envPath)) {
    throw new Error('frontend/.env not found and NEXT_PUBLIC_FIREBASE_API_KEY not set');
  }
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*NEXT_PUBLIC_FIREBASE_API_KEY\s*=\s*(.+?)\s*$/);
    if (match) {
      return match[1].replace(/^['"]|['"]$/g, '').trim();
    }
  }
  throw new Error('NEXT_PUBLIC_FIREBASE_API_KEY missing in frontend/.env');
}

function httpsJson(url, payload) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const body = JSON.stringify(payload);
    const req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch (_) {}
          resolve({ statusCode: res.statusCode, body: json });
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function listenAsync(app) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => resolve(server));
    server.on('error', reject);
  });
}

function localHttp(server, method, pathName, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: pathName,
        method,
        headers: reqHeaders
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch (_) {}
          resolve({ statusCode: res.statusCode, body: json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runIsolatedLiveE2E() {
  if (!process.argv.includes('--execute-isolated')) {
    console.log('ℹ️ Dry safety guard: pass --execute-isolated to run the isolated synthetic live E2E test.');
    process.exit(0);
  }

  const db = getDb();
  const auth = getFirebaseAuth();
  const webApiKey = loadFrontendWebApiKey();

  const syntheticId = 9990000 + Math.floor(Math.random() * 9000);
  const syntheticUid = `dossier_synthetic_e2e_${syntheticId}`;
  const syntheticEmail = `synthetic.e2e.${syntheticId}.${Date.now()}@dossier-test.invalid`;
  const syntheticPassword = `SyN#${crypto.randomBytes(12).toString('hex')}!9`;

  const userRef = db.collection('users').doc(String(syntheticId));
  let server = null;
  let authCreated = false;
  let firestoreCreated = false;

  console.log('🔐 Starting Isolated Live Firebase Auth + Firestore E2E Verification...\n');

  try {
    // 0. Collision guard before creating synthetic record
    const existingFs = await userRef.get();
    assert(!existingFs.exists, `Collision: Firestore users/${syntheticId} already exists`);
    let authExists = true;
    try {
      await auth.getUser(syntheticUid);
    } catch (e) {
      if (e.code === 'auth/user-not-found') authExists = false;
      else throw e;
    }
    assert(!authExists, `Collision: Firebase Auth uid ${syntheticUid} already exists`);

    // 1. Seed isolated synthetic Firestore user document (unlinked initially)
    const bcryptHash = await bcrypt.hash(syntheticPassword, 10);
    assert.strictEqual(selectValidBcryptHash({ password_hash: bcryptHash }), bcryptHash);
    const nowIso = new Date().toISOString();

    await userRef.set({
      id: syntheticId,
      username: `synthetic_e2e_${syntheticId}`,
      name: 'Synthetic E2E User',
      full_name: 'Synthetic E2E User',
      email: syntheticEmail,
      email_lower: syntheticEmail,
      role: 'owner',
      permissions: ['contacts:read'],
      status: 'active',
      is_active: 1,
      isActive: true,
      firebase_uid: null,
      _isSyntheticTest: true,
      is_synthetic_test: true,
      created_at: nowIso,
      updated_at: nowIso
    });
    firestoreCreated = true;
    console.log('  ✅ [1/8] Isolated synthetic Firestore user document created safely.');

    // 2. Import into real Firebase Auth with BCRYPT password hash
    const importRes = await auth.importUsers(
      [
        {
          uid: syntheticUid,
          email: syntheticEmail,
          emailVerified: true,
          displayName: 'Synthetic E2E User',
          disabled: false,
          passwordHash: Buffer.from(bcryptHash, 'utf8')
        }
      ],
      { hash: { algorithm: 'BCRYPT' } }
    );
    assert.strictEqual(importRes.failureCount, 0, 'importUsers(BCRYPT) failed');
    assert.strictEqual(importRes.successCount, 1);
    authCreated = true;
    console.log('  ✅ [2/8] Firebase Admin importUsers(BCRYPT) succeeded in project dossier-293fc.');

    // 3. Atomic single-doc Firestore UID link via linkUserFirebaseUid
    const link1 = await linkUserFirebaseUid(syntheticId, syntheticUid);
    assert.deepStrictEqual(link1, { id: syntheticId, firebase_uid: syntheticUid, alreadyLinked: false });
    const link2 = await linkUserFirebaseUid(syntheticId, syntheticUid);
    assert.deepStrictEqual(link2, { id: syntheticId, firebase_uid: syntheticUid, alreadyLinked: true });
    console.log('  ✅ [3/8] Live Firestore linkUserFirebaseUid transaction linked UID idempotently.');

    // 4. Sign in via real Firebase Identity Toolkit using BCRYPT password to obtain real ID token
    const signInRes = await httpsJson(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${webApiKey}`,
      { email: syntheticEmail, password: syntheticPassword, returnSecureToken: true }
    );
    assert.strictEqual(signInRes.statusCode, 200, `Real Firebase signInWithPassword failed: HTTP ${signInRes.statusCode}`);
    const idToken = signInRes.body && signInRes.body.idToken;
    assert(typeof idToken === 'string' && idToken.length > 50, 'Missing real Firebase ID token');
    assert.strictEqual(signInRes.body.localId, syntheticUid);
    console.log('  ✅ [4/8] Real Firebase Email/Password sign-in with imported BCRYPT hash issued valid ID token.');

    // 5. Boot real Express server & verify GET /api/v1/auth/me + negative 401 checks
    const app = require('../server');
    server = await listenAsync(app);

    const noTokenRes = await localHttp(server, 'GET', '/api/v1/auth/me');
    assert.strictEqual(noTokenRes.statusCode, 401);
    const badTokenRes = await localHttp(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer not.a.real.jwt' });
    assert.strictEqual(badTokenRes.statusCode, 401);

    const meRes = await localHttp(server, 'GET', '/api/v1/auth/me', { Authorization: `Bearer ${idToken}` });
    assert.strictEqual(meRes.statusCode, 200, `Expected 200 on /auth/me, got ${meRes.statusCode}`);
    assert.strictEqual(meRes.body.user.uid, syntheticUid);
    assert.strictEqual(meRes.body.user.id, syntheticId);
    assert.strictEqual(meRes.body.user.role, 'owner');
    assert.deepStrictEqual(meRes.body.user.permissions, ['contacts:read']);
    assert.strictEqual(meRes.body.user.isActive, true);
    console.log('  ✅ [5/8] Real Express /api/v1/auth/me verified ID token and returned trusted Firestore profile.');

    // 6. Verify RBAC privilege escalation protection & protected /api/v1/contacts access
    const escRes = await localHttp(
      server,
      'PUT',
      '/api/v1/auth/profile',
      { Authorization: `Bearer ${idToken}` },
      { full_name: 'Synthetic E2E Updated', role: 'admin', permissions: ['all'] }
    );
    assert.strictEqual(escRes.statusCode, 200);
    assert.strictEqual(escRes.body.user.full_name, 'Synthetic E2E Updated');
    assert.strictEqual(escRes.body.user.role, 'owner', 'Client-supplied role MUST NOT escalate');
    assert.deepStrictEqual(escRes.body.user.permissions, ['contacts:read']);

    const contactsRes = await localHttp(server, 'GET', '/api/v1/contacts', { Authorization: `Bearer ${idToken}` });
    assert.strictEqual(contactsRes.statusCode, 200);
    console.log('  ✅ [6/8] Role escalation blocked on /auth/profile & protected /contacts route authorized cleanly.');

    // 7. Disabled Firestore account rejection (403) + Disabled Firebase Auth user rejection (403)
    await userRef.update({ isActive: false, is_active: 0, status: 'disabled', updated_at: new Date().toISOString() });
    invalidateUserAuthCache(syntheticUid);
    const disabledFsRes = await localHttp(server, 'GET', '/api/v1/auth/me', { Authorization: `Bearer ${idToken}` });
    assert.strictEqual(disabledFsRes.statusCode, 403, `Expected 403 for disabled Firestore user, got ${disabledFsRes.statusCode}`);

    await userRef.update({ isActive: true, is_active: 1, status: 'active', updated_at: new Date().toISOString() });
    invalidateUserAuthCache(syntheticUid);
    await auth.updateUser(syntheticUid, { disabled: true });
    // Wait >1s because updateUser(disabled) / checkRevoked semantics
    const disabledAuthRes = await localHttp(server, 'GET', '/api/v1/auth/me', { Authorization: `Bearer ${idToken}` });
    assert.strictEqual(disabledAuthRes.statusCode, 403, `Expected 403 for disabled Firebase Auth user, got ${disabledAuthRes.statusCode}`);
    console.log('  ✅ [7/8] Disabled Firestore profile & disabled Firebase Auth account both rejected with HTTP 403.');

    // 8. Re-enable Auth, obtain fresh ID token, wait >1100ms, call POST /auth/logout, verify token revocation
    await auth.updateUser(syntheticUid, { disabled: false });
    const signIn2 = await httpsJson(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${webApiKey}`,
      { email: syntheticEmail, password: syntheticPassword, returnSecureToken: true }
    );
    assert.strictEqual(signIn2.statusCode, 200);
    const idToken2 = signIn2.body.idToken;

    // 8a. Standard logout clears cache without revoking refresh tokens across devices
    const softLogoutRes = await localHttp(
      server,
      'POST',
      '/api/v1/auth/logout',
      { Authorization: `Bearer ${idToken2}` },
      { revokeSessions: false }
    );
    assert.strictEqual(softLogoutRes.statusCode, 200);
    assert.strictEqual(softLogoutRes.body.tokensRevoked, false);

    // 8b. Explicit session revocation (revokeSessions: true) invalidates idToken2 under checkRevoked=true
    // Advance past 1-second tokensValidAfterTime boundary so revokeRefreshTokens invalidates idToken2 deterministically
    await new Promise((r) => setTimeout(r, 1200));
    const logoutRes = await localHttp(
      server,
      'POST',
      '/api/v1/auth/logout',
      { Authorization: `Bearer ${idToken2}` },
      { revokeSessions: true }
    );
    assert.strictEqual(logoutRes.statusCode, 200);
    assert.strictEqual(logoutRes.body.tokensRevoked, true);

    const postRevokeRes = await localHttp(server, 'GET', '/api/v1/auth/me', { Authorization: `Bearer ${idToken2}` });
    assert.strictEqual(postRevokeRes.statusCode, 401, `Expected 401 after logout revocation, got ${postRevokeRes.statusCode}`);
    console.log('  ✅ [8/8] Standard logout & server-side session revocation (checkRevoked -> 401) verified.');

    console.log('\n🎉 ALL 8 LIVE ISOLATED FIREBASE AUTH E2E CHECKS PASSED!');
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    invalidateUserAuthCache(syntheticUid);
    if (firestoreCreated) {
      await userRef.delete().catch((e) => console.error('Cleanup Firestore error:', e.message));
    }
    if (authCreated) {
      await auth.deleteUser(syntheticUid).catch((e) => console.error('Cleanup Auth error:', e.message));
    }
    // Assert cleanup succeeded
    const afterFs = await userRef.get();
    assert(!afterFs.exists, 'Synthetic Firestore document must be deleted during cleanup');
    let afterAuth = true;
    try {
      await auth.getUser(syntheticUid);
    } catch (e) {
      if (e.code === 'auth/user-not-found') afterAuth = false;
    }
    assert(!afterAuth, 'Synthetic Firebase Auth user must be deleted during cleanup');
    console.log('🧹 Verified clean removal of isolated synthetic Auth user & Firestore document.');
  }
}

runIsolatedLiveE2E()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Live E2E verification failed:', err.message || err);
    process.exit(1);
  });
