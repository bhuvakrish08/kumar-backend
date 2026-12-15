/**
 * Backend Firebase Authentication & RBAC Verification Suite [MOCKED]
 *
 * Tests all required Firebase Admin verification, error status codes,
 * Firestore profile loading, revocation checks, wrong-project audience rejection,
 * deleted user handling, RBAC enforcement, registration safety, and migration checks
 * without touching production user data.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const assert = require('assert');
const http = require('http');
const express = require('express');

const { getFirebaseApp, getFirebaseAuth, admin } = require('../config/firebase');
const {
  createFirebaseAuthMiddleware,
  requireRole,
  requirePermission,
  clearUserAuthCache
} = require('../middleware/verifyFirebaseToken');
const { isValidBcryptHash, deterministicUidForUser } = require('../scripts/migrate_users_to_firebase_auth');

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
  console.log('🧪 Starting Backend Firebase Auth & RBAC Test Suite [MOCKED]...\n');
  clearUserAuthCache();

  // 1. Firebase Admin singleton & getFirebaseAuth
  const app1 = getFirebaseApp();
  const app2 = getFirebaseApp();
  assert.strictEqual(app1, app2, 'getFirebaseApp must be singleton');
  assert.strictEqual(typeof getFirebaseAuth().verifyIdToken, 'function');
  assert.strictEqual(typeof admin.auth().verifyIdToken, 'function');
  console.log('  ✅ [1/10] Firebase Admin singleton & auth() compatibility verified.');

  // Mock users & tokens covering all edge cases
  const firestoreProfiles = {
    fb_uid_owner_a: {
      id: 10012,
      firebase_uid: 'fb_uid_owner_a',
      username: 'owner_a',
      email: 'owner_a@example.com',
      role: 'owner',
      permissions: ['contacts:read', 'contacts:write'],
      isActive: true
    },
    fb_uid_demo: {
      id: 10099,
      firebase_uid: 'fb_uid_demo',
      username: 'dossier_demo',
      email: 'demo@dossier.local',
      role: 'demo',
      permissions: ['contacts:read'],
      is_demo_account: true,
      isActive: true
    },
    fb_uid_disabled_fs: {
      id: 10055,
      firebase_uid: 'fb_uid_disabled_fs',
      username: 'disabled_user',
      email: 'disabled_fs@example.com',
      role: 'owner',
      isActive: false
    }
  };

  let lastCheckRevokedArg = null;
  const mockAuth = {
    verifyIdToken: async (token, checkRevoked) => {
      lastCheckRevokedArg = checkRevoked;
      if (token === 'valid_owner_a') {
        return { uid: 'fb_uid_owner_a', email: 'owner_a@example.com', email_verified: true, aud: 'dossier-293fc' };
      }
      if (token === 'valid_demo') {
        return { uid: 'fb_uid_demo', email: 'demo@dossier.local', email_verified: true, aud: 'dossier-293fc' };
      }
      if (token === 'valid_no_profile') {
        return { uid: 'fb_uid_missing', email: 'missing@example.com', aud: 'dossier-293fc' };
      }
      if (token === 'valid_disabled_fs') {
        return { uid: 'fb_uid_disabled_fs', email: 'disabled_fs@example.com', aud: 'dossier-293fc' };
      }
      if (token === 'wrong_project_token') {
        return { uid: 'fb_uid_owner_a', email: 'owner_a@example.com', aud: 'other-firebase-project' };
      }
      if (token === 'wrong_issuer_token') {
        return { uid: 'fb_uid_owner_a', email: 'owner_a@example.com', aud: 'dossier-293fc', iss: 'https://securetoken.google.com/other-firebase-project' };
      }
      if (token === 'expired_token') {
        const err = new Error('Token expired');
        err.code = 'auth/id-token-expired';
        throw err;
      }
      if (token === 'revoked_token') {
        const err = new Error('Token revoked');
        err.code = 'auth/id-token-revoked';
        throw err;
      }
      if (token === 'deleted_user_token') {
        const err = new Error('No user record');
        err.code = 'auth/user-not-found';
        throw err;
      }
      if (token === 'disabled_fb_token') {
        const err = new Error('User disabled in Firebase');
        err.code = 'auth/user-disabled';
        throw err;
      }
      const err = new Error('Invalid ID token');
      err.code = 'auth/argument-error';
      throw err;
    }
  };

  const { verifyFirebaseToken, verifyFirebaseTokenStrict } = createFirebaseAuthMiddleware({
    authProvider: () => mockAuth,
    userLoader: async (uid) => firestoreProfiles[uid] || null,
    expectedProjectId: 'dossier-293fc',
    checkRevoked: false,
    useCache: false
  });

  const testApp = express();
  testApp.use(express.json());
  testApp.get('/api/v1/auth/me', verifyFirebaseToken, (req, res) => {
    res.json({ user: req.user, auth: req.auth });
  });
  testApp.put('/api/v1/auth/change-credentials', verifyFirebaseTokenStrict, (req, res) => {
    res.json({ ok: true, uid: req.auth.uid });
  });
  testApp.get('/api/v1/admin-only', verifyFirebaseToken, requireRole('owner'), (req, res) => {
    res.json({ ok: true, userId: req.user.id });
  });
  testApp.post('/api/v1/write-contacts', verifyFirebaseToken, requirePermission('contacts:write'), (req, res) => {
    res.json({ ok: true });
  });

  const server = await listenAsync(testApp);
  try {
    // 2. Missing / malformed Bearer tokens -> 401
    const rNoHdr = await httpRequest(server, 'GET', '/api/v1/auth/me');
    assert.strictEqual(rNoHdr.statusCode, 401);
    const rBadFmt = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Basic abc123' });
    assert.strictEqual(rBadFmt.statusCode, 401);
    const rInvalid = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer tampered_jwt' });
    assert.strictEqual(rInvalid.statusCode, 401);
    console.log('  ✅ [2/10] Missing, malformed, and invalid tokens rejected with HTTP 401.');

    // 3. Expired, revoked, deleted user, wrong-project audience, wrong issuer -> 401
    for (const badTok of ['expired_token', 'revoked_token', 'deleted_user_token', 'wrong_project_token', 'wrong_issuer_token']) {
      const r = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: `Bearer ${badTok}` });
      assert.strictEqual(r.statusCode, 401, `Expected 401 for ${badTok}, got ${r.statusCode}`);
    }
    console.log('  ✅ [3/10] Expired, revoked, deleted user, wrong-project, and wrong-issuer tokens rejected with HTTP 401.');

    // 4. Disabled Firebase user & disabled Firestore profile -> 403
    const rDisFb = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer disabled_fb_token' });
    assert.strictEqual(rDisFb.statusCode, 403);
    const rDisFs = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer valid_disabled_fs' });
    assert.strictEqual(rDisFs.statusCode, 403);
    console.log('  ✅ [4/10] Disabled Firebase user and disabled Firestore profile rejected with HTTP 403.');

    // 5. Missing Firestore profile -> 401
    const rMissing = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer valid_no_profile' });
    assert.strictEqual(rMissing.statusCode, 401);
    console.log('  ✅ [5/10] Missing Firestore profile rejected with HTTP 401.');

    // 6. Valid token attaches req.auth & trusted req.user (preserves numeric id & role)
    const rValid = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer valid_owner_a' });
    assert.strictEqual(rValid.statusCode, 200);
    assert.strictEqual(rValid.body.user.id, 10012);
    assert.strictEqual(rValid.body.user.role, 'owner');
    assert.strictEqual(rValid.body.auth.uid, 'fb_uid_owner_a');
    assert.strictEqual(rValid.headers['cache-control'].includes('no-store'), true);
    console.log('  ✅ [6/10] Valid Firebase token attaches req.auth & trusted Firestore req.user.');

    // 7. Strict revocation check passes checkRevoked=true to verifyIdToken
    const rStrict = await httpRequest(server, 'PUT', '/api/v1/auth/change-credentials', { Authorization: 'Bearer valid_owner_a' }, {});
    assert.strictEqual(rStrict.statusCode, 200);
    assert.strictEqual(lastCheckRevokedArg, true, 'verifyFirebaseTokenStrict must enforce verifyIdToken(..., true)');
    console.log('  ✅ [7/10] Sensitive endpoint enforces verifyIdToken(token, true) revocation check.');

    // 8. RBAC requireRole & requirePermission ignore client role tampering
    const rDemoAdmin = await httpRequest(server, 'GET', '/api/v1/admin-only', {
      Authorization: 'Bearer valid_demo',
      'X-Role': 'owner'
    });
    assert.strictEqual(rDemoAdmin.statusCode, 403);
    const rDemoWrite = await httpRequest(server, 'POST', '/api/v1/write-contacts', { Authorization: 'Bearer valid_demo' }, {});
    assert.strictEqual(rDemoWrite.statusCode, 403);
    const rOwnerAdmin = await httpRequest(server, 'GET', '/api/v1/admin-only', { Authorization: 'Bearer valid_owner_a' });
    assert.strictEqual(rOwnerAdmin.statusCode, 200);
    console.log('  ✅ [8/10] RBAC requireRole & requirePermission enforce server-side Firestore roles.');

    // 9. Auth routes expose strictly /me, /register, /profile, /change-credentials (no custom JWT routes)
    const authRoutes = require('../routes/authRoutes');
    const mountedPaths = authRoutes.stack
      .filter((layer) => layer.route)
      .map((layer) => ({ path: layer.route.path, methods: Object.keys(layer.route.methods) }));
    for (const forbiddenRoute of ['/login', '/refresh', '/logout', '/forgot-password', '/verify-otp', '/reset-password']) {
      assert(!mountedPaths.some((r) => r.path === forbiddenRoute), `Obsolete custom auth route ${forbiddenRoute} must not exist`);
    }
    assert(mountedPaths.some((r) => r.path === '/me' && r.methods.includes('get')));
    assert(mountedPaths.some((r) => r.path === '/register' && r.methods.includes('post')));
    assert(mountedPaths.some((r) => r.path === '/profile' && r.methods.includes('put')));
    assert(mountedPaths.some((r) => r.path === '/change-credentials' && r.methods.includes('put')));
    console.log('  ✅ [9/10] Auth routes expose strictly Firebase endpoints (zero custom JWT login/refresh/logout).');

    // 10. Migration hash & deterministic UID helpers
    assert.strictEqual(isValidBcryptHash('$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy'), true);
    assert.strictEqual(isValidBcryptHash('plaintext_bad_hash'), false);
    assert.strictEqual(deterministicUidForUser({ id: 10023 }), 'dossier_user_10023');
    console.log('  ✅ [10/10] Migration hash validator & deterministic UID helpers verified.');

    console.log('\n🎉 ALL 10 BACKEND FIREBASE AUTH & RBAC CHECKS PASSED [MOCKED]!');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

runTests().catch((err) => {
  console.error('❌ Backend Firebase Auth test failure:', err);
  process.exit(1);
});
