/**
 * Comprehensive Firebase Authentication Migration Test Suite (Backend)
 *
 * Tests all 10 required backend Firebase Auth verification, authorization,
 * role isolation, and Express route integration scenarios without modifying
 * production user records.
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
  clearUserAuthCache
} = require('../middleware/verifyFirebaseToken');
const authCompat = require('../middleware/authMiddleware');
const { isValidBcryptHash, deterministicUidForUser } = require('../scripts/migrate_users_to_firebase_auth');

function listenAsync(app) {
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function httpRequest(server, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const opt = {
      hostname: '127.0.0.1',
      port: addr.port,
      path: reqPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      }
    };
    const req = http.request(opt, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = raw;
        try { json = JSON.parse(raw); } catch {}
        resolve({ statusCode: res.statusCode, headers: res.headers, body: json });
      });
    });
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

async function runFirebaseAuthTests() {
  console.log('🔐 Starting Backend Firebase Authentication Verification Suite...\n');
  clearUserAuthCache();

  // Verify Firebase Admin singleton initialization
  const app1 = getFirebaseApp();
  const app2 = getFirebaseApp();
  const auth1 = getFirebaseAuth();
  assert.strictEqual(app1, app2, 'Firebase Admin app must be a singleton');
  assert.strictEqual(admin.apps.length, 1, 'Expected exactly 1 initialized Firebase Admin app');
  assert.strictEqual(typeof auth1.verifyIdToken, 'function', 'getFirebaseAuth().verifyIdToken must be available');
  assert.strictEqual(authCompat.requireAuth, authCompat.verifyFirebaseToken, 'authMiddleware.requireAuth must alias verifyFirebaseToken');
  console.log('  ✅ [0/10] Firebase Admin singleton & auth compatibility shim verified.');

  // Synthetic test users & token table
  const syntheticProfiles = new Map([
    ['fb_uid_owner_a', {
      id: 9001,
      firebase_uid: 'fb_uid_owner_a',
      username: 'owner_a',
      email: 'owner_a@example.com',
      full_name: 'Owner A',
      role: 'owner',
      permissions: ['contacts:read', 'contacts:write'],
      status: 'active',
      isActive: true,
      is_demo_account: false,
      phone_region: 'US'
    }],
    ['fb_uid_owner_b', {
      id: 9002,
      firebase_uid: 'fb_uid_owner_b',
      username: 'owner_b',
      email: 'owner_b@example.com',
      full_name: 'Owner B',
      role: 'owner',
      permissions: ['contacts:read'],
      status: 'active',
      isActive: true,
      is_demo_account: false,
      phone_region: 'IN'
    }],
    ['fb_uid_demo', {
      id: 9003,
      firebase_uid: 'fb_uid_demo',
      username: 'dossier_demo',
      email: 'demo@dossier.local',
      full_name: 'Dossier Demo',
      role: 'demo',
      permissions: [],
      status: 'active',
      isActive: true,
      is_demo_account: true
    }],
    ['fb_uid_disabled_fs', {
      id: 9004,
      firebase_uid: 'fb_uid_disabled_fs',
      username: 'disabled_fs',
      email: 'disabled_fs@example.com',
      role: 'owner',
      status: 'disabled',
      isActive: false,
      is_demo_account: false
    }]
  ]);

  const mockAdminAuth = {
    async verifyIdToken(token) {
      if (token === 'valid_owner_a') return { uid: 'fb_uid_owner_a', email: 'owner_a@example.com' };
      if (token === 'valid_owner_b') return { uid: 'fb_uid_owner_b', email: 'owner_b@example.com' };
      if (token === 'valid_demo') return { uid: 'fb_uid_demo', email: 'demo@dossier.local' };
      if (token === 'valid_no_profile') return { uid: 'fb_uid_missing', email: 'missing@example.com' };
      if (token === 'valid_disabled_fs') return { uid: 'fb_uid_disabled_fs', email: 'disabled_fs@example.com' };
      if (token === 'expired_token') {
        const err = new Error('Firebase ID token has expired');
        err.code = 'auth/id-token-expired';
        throw err;
      }
      if (token === 'disabled_fb_token') {
        const err = new Error('User disabled in Firebase Auth');
        err.code = 'auth/user-disabled';
        throw err;
      }
      const err = new Error('Invalid token');
      err.code = 'auth/argument-error';
      throw err;
    }
  };

  const { verifyFirebaseToken } = createFirebaseAuthMiddleware({
    authProvider: () => mockAdminAuth,
    userLoader: async (uid) => syntheticProfiles.get(uid) || null,
    useCache: false
  });

  const tenantRecords = [
    { id: 1, owner_user_id: 9001, name: 'Owner A Private Contact' },
    { id: 2, owner_user_id: 9002, name: 'Owner B Private Contact' }
  ];

  const app = express();
  app.use(express.json());
  app.get('/api/v1/auth/me', verifyFirebaseToken, (req, res) => {
    res.json({ user: req.user });
  });
  app.post('/api/v1/auth/spoof-role-check', verifyFirebaseToken, (req, res) => {
    res.json({ trustedRole: req.user.role, trustedUid: req.user.uid, trustedId: req.user.id });
  });
  app.get('/api/v1/owner-only', verifyFirebaseToken, requireRole('owner'), (req, res) => {
    res.json({ ok: true, role: req.user.role });
  });
  app.get('/api/v1/contacts', verifyFirebaseToken, (req, res) => {
    res.json(tenantRecords.filter((r) => String(r.owner_user_id) === String(req.user.id)));
  });

  const server = await listenAsync(app);

  try {
    // 1. No Authorization header -> 401
    const r1 = await httpRequest(server, 'GET', '/api/v1/auth/me');
    assert.strictEqual(r1.statusCode, 401);
    console.log('  ✅ [1/10] Missing Authorization header returns HTTP 401.');

    // 2. Invalid token -> 401 (plus malformed Bearer)
    const r2a = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Basic abc123' });
    const r2b = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer bad.jwt.token' });
    assert.strictEqual(r2a.statusCode, 401);
    assert.strictEqual(r2b.statusCode, 401);
    console.log('  ✅ [2/10] Malformed and invalid Bearer tokens return HTTP 401.');

    // 3. Expired token -> 401
    const r3 = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer expired_token' });
    assert.strictEqual(r3.statusCode, 401);
    assert(r3.body.error.includes('expired'), 'Expected expired token message');
    console.log('  ✅ [3/10] Expired Firebase ID token returns HTTP 401.');

    // 4. Valid token succeeds + ignores client-supplied role
    const r4 = await httpRequest(
      server,
      'POST',
      '/api/v1/auth/spoof-role-check',
      { Authorization: 'Bearer valid_demo' },
      { role: 'superadmin', uid: 'spoofed' }
    );
    assert.strictEqual(r4.statusCode, 200);
    assert.strictEqual(r4.body.trustedRole, 'demo');
    assert.strictEqual(r4.body.trustedUid, 'fb_uid_demo');
    assert.strictEqual(r4.body.trustedId, 9003);
    console.log('  ✅ [4/10] Valid Firebase token succeeds & never trusts client-supplied role/uid.');

    // 5. Missing Firestore profile -> 401
    const r5 = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer valid_no_profile' });
    assert.strictEqual(r5.statusCode, 401);
    console.log('  ✅ [5/10] Authenticated Firebase UID without Firestore profile is rejected (401).');

    // 6. Disabled account (both Firebase Auth disabled & Firestore inactive) -> 403
    const r6a = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer disabled_fb_token' });
    const r6b = await httpRequest(server, 'GET', '/api/v1/auth/me', { Authorization: 'Bearer valid_disabled_fs' });
    assert.strictEqual(r6a.statusCode, 403);
    assert.strictEqual(r6b.statusCode, 403);
    console.log('  ✅ [6/10] Disabled Firebase & inactive Firestore accounts are rejected (403).');

    // 7. Existing role authorization works
    const r7 = await httpRequest(server, 'GET', '/api/v1/owner-only', { Authorization: 'Bearer valid_owner_a' });
    assert.strictEqual(r7.statusCode, 200);
    assert.strictEqual(r7.body.role, 'owner');
    console.log('  ✅ [7/10] Existing owner RBAC authorization passes (200).');

    // 8. Unauthorized role -> 403
    const r8 = await httpRequest(server, 'GET', '/api/v1/owner-only', { Authorization: 'Bearer valid_demo' });
    assert.strictEqual(r8.statusCode, 403);
    console.log('  ✅ [8/10] Unauthorized role returns HTTP 403.');

    // 9. Tenant/owner isolation works cleanly using preserved numeric id
    const r9a = await httpRequest(server, 'GET', '/api/v1/contacts', { Authorization: 'Bearer valid_owner_a' });
    const r9b = await httpRequest(server, 'GET', '/api/v1/contacts', { Authorization: 'Bearer valid_owner_b' });
    assert.strictEqual(r9a.body.length, 1);
    assert.strictEqual(r9a.body[0].owner_user_id, 9001);
    assert.strictEqual(r9b.body.length, 1);
    assert.strictEqual(r9b.body[0].owner_user_id, 9002);
    console.log('  ✅ [9/10] Owner/tenant data isolation preserved across numeric owner_user_id.');

    // 10. Real server.js routes require Firebase Bearer tokens (no cookie auth bypass)
    const prodApp = require('../server');
    const prodSrv = await listenAsync(prodApp);
    try {
      const r10a = await httpRequest(prodSrv, 'GET', '/api/v1/auth/me');
      const r10b = await httpRequest(prodSrv, 'GET', '/api/v1/contacts', { Cookie: 'dossier_session=legacy.jwt.cookie' });
      const r10c = await httpRequest(prodSrv, 'POST', '/api/v1/auth/login', {}, { username: 'a', password: 'b' });
      assert.strictEqual(r10a.statusCode, 401);
      assert.strictEqual(r10b.statusCode, 401);
      assert.strictEqual(r10c.statusCode, 404);
    } finally {
      prodSrv.close();
    }
    assert(isValidBcryptHash('$2a$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234'));
    assert.strictEqual(deterministicUidForUser({ id: 10012 }), 'dossier_user_10012');
    console.log('  ✅ [10/10] Production Express routes enforce Bearer verification & legacy cookie/login endpoints removed.');

    console.log('\n🎉 ALL 10 BACKEND FIREBASE AUTHENTICATION TESTS PASSED!');
  } finally {
    server.close();
  }
}

if (require.main === module) {
  runFirebaseAuthTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ Test failed:', err);
      process.exit(1);
    });
}

module.exports = { runFirebaseAuthTests };
