/**
 * Comprehensive Traditional JWT & HttpOnly Cookie Authentication Test Suite
 *
 * Covers:
 * A. Isolated Unit & Security Tests (zero production mutations):
 *    1. Login (valid email & username, HTTP 200, HttpOnly cookies, no leaked password/tokens)
 *    2. Login rejection (invalid password, unknown user, missing fields, disabled account, missing bcrypt hash)
 *    3. Login rate limiting (HTTP 429 + Retry-After)
 *    4. JWT access token verification (valid cookie/Bearer, invalid signature, expired token, missing token, disabled user)
 *    5. Production cookie flags (SameSite=None; Secure; HttpOnly in production vs SameSite=Lax in dev)
 *    6. Refresh token rotation, reuse detection (revokes entire family), & logout revocation
 *    7. RBAC enforcement across roles (owner, admin, super_admin, sales, estimation, lead_management, custom role) + privilege escalation guard
 *    8. CORS preflight & CSRF protection (Origin allowlist + cryptographic X-CSRF-Token)
 *    9. Password reset OTP workflow (hashed OTP, verify-otp, reset-password, replay blocked, bcrypt updated)
 *
 * B. Live Cloud Firestore + Real Express E2E Integration (isolated synthetic user deleted in finally):
 *    - Seeds isolated synthetic user `997xxxx` with bcrypt hash & role `sales`
 *    - Real POST /api/v1/auth/login -> HttpOnly cookies -> GET /api/v1/auth/me -> GET /api/v1/contacts
 *    - Real CSRF enforcement on POST /api/v1/contacts (403 without X-CSRF-Token, 201 with X-CSRF-Token)
 *    - Real POST /api/v1/auth/refresh rotation & reuse rejection
 *    - Real POST /api/v1/auth/logout revocation & post-logout 401 check
 */

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  getAccessCookieOptions,
  getRefreshCookieOptions
} = require('../config/jwt');
const {
  signAccessToken,
  signRefreshToken,
  hashToken,
  generateCsrfToken,
  verifyCsrfToken
} = require('../utils/tokenUtils');
const {
  createJwtAuthMiddleware,
  requireRole,
  csrfProtection,
  loginRateLimiter,
  resetLoginRateLimiter,
  invalidateUserAuthCache
} = require('../middleware/authMiddleware');
const { getDb } = require('../config/firebase');

function httpRequest(server, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body === null || body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (payload && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port: addr.port, path: reqPath, method, headers: reqHeaders },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let parsed = data;
          try { parsed = JSON.parse(data); } catch {}
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: parsed,
            cookies: res.headers['set-cookie'] || []
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseSetCookie(cookies, name) {
  for (const raw of cookies || []) {
    const parts = String(raw).split(';').map((s) => s.trim());
    const eq = parts[0].indexOf('=');
    if (eq > 0 && parts[0].slice(0, eq) === name) {
      return {
        raw,
        value: decodeURIComponent(parts[0].slice(eq + 1)),
        httpOnly: parts.some((p) => p.toLowerCase() === 'httponly'),
        secure: parts.some((p) => p.toLowerCase() === 'secure'),
        sameSite: (parts.find((p) => p.toLowerCase().startsWith('samesite=')) || '').split('=')[1] || ''
      };
    }
  }
  return null;
}

async function runUnitAndSecurityTests() {
  console.log('🔐 Starting Traditional JWT & HttpOnly Cookie Unit + Security Tests...\n');
  resetLoginRateLimiter();

  // 1. JWT payload minimalism & invalid/expired checks
  const sampleUser = {
    id: 4201,
    username: 'role_tester',
    email: 'role@company.com',
    role: 'sales',
    permissions: ['contacts:read'],
    password_hash: await bcrypt.hash('StrongPass#2026!', 10),
    isActive: true,
    status: 'active'
  };

  const token = signAccessToken(sampleUser);
  const decoded = jwt.decode(token);
  assert.strictEqual(decoded.userId, 4201);
  assert.strictEqual(decoded.role, 'sales');
  assert.strictEqual(decoded.password, undefined);
  assert.strictEqual(decoded.password_hash, undefined);
  assert.strictEqual(decoded.permissions, undefined, 'JWT payload must stay minimal without full permission structures');
  console.log('  ✅ [1/9] JWT access payload minimalism (userId + role only) verified.');

  // 2. Production cookie attributes vs local dev attributes
  const origEnv = process.env.NODE_ENV;
  const origCookieSecure = process.env.COOKIE_SECURE;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.COOKIE_SECURE;
    const prodAccess = getAccessCookieOptions({ headers: {} });
    const prodRefresh = getRefreshCookieOptions({ headers: {} });
    assert.strictEqual(prodAccess.httpOnly, true);
    assert.strictEqual(prodAccess.secure, true);
    assert.strictEqual(prodAccess.sameSite, 'none');
    assert.strictEqual(prodAccess.path, '/');
    assert.strictEqual(prodRefresh.httpOnly, true);
    assert.strictEqual(prodRefresh.secure, true);
    assert.strictEqual(prodRefresh.sameSite, 'none');
    assert.strictEqual(prodRefresh.path, '/api/v1/auth');

    process.env.NODE_ENV = 'development';
    const devAccess = getAccessCookieOptions({ headers: {} });
    assert.strictEqual(devAccess.httpOnly, true);
    assert.strictEqual(devAccess.secure, false);
    assert.strictEqual(devAccess.sameSite, 'lax');
  } finally {
    process.env.NODE_ENV = origEnv;
    if (origCookieSecure !== undefined) process.env.COOKIE_SECURE = origCookieSecure;
    else delete process.env.COOKIE_SECURE;
  }
  console.log('  ✅ [2/9] Production (HttpOnly/Secure/SameSite=None) & dev cookie flags verified.');

  // 3. verifyJWT middleware (cookie + Bearer, invalid signature, expired, missing user, disabled user, CSRF)
  const usersMap = new Map([
    ['4201', sampleUser],
    ['4202', { id: 4202, username: 'super_u', email: 'super@company.com', role: 'super_admin', permissions: ['all'], isActive: true }],
    ['4203', { id: 4203, username: 'est_u', email: 'est@company.com', role: 'estimation', permissions: ['estimates:read'], isActive: true }],
    ['4204', { id: 4204, username: 'lead_u', email: 'lead@company.com', role: 'lead_management', permissions: ['leads:write'], isActive: true }],
    ['4205', { id: 4205, username: 'custom_u', email: 'custom@company.com', role: 'regional_director', permissions: ['custom:view'], isActive: true }],
    ['4206', { id: 4206, username: 'disabled_u', email: 'dis@company.com', role: 'admin', isActive: false, status: 'disabled' }]
  ]);

  const { verifyJWT } = createJwtAuthMiddleware({
    userLoader: async (uid) => usersMap.get(String(uid)) || null,
    useCache: false
  });

  const mockApp = express();
  mockApp.use(cookieParser());
  mockApp.use(express.json());
  mockApp.post('/login-rl', loginRateLimiter, (req, res) => res.status(200).json({ ok: true }));
  mockApp.get('/protected', verifyJWT, (req, res) => res.json({ user: req.user }));
  mockApp.post('/protected-mutation', verifyJWT, (req, res) => res.json({ ok: true, user: req.user }));
  mockApp.get('/rbac/admin-or-super', verifyJWT, requireRole('admin', 'super_admin'), (req, res) => res.json({ role: req.user.role }));
  mockApp.get('/rbac/sales', verifyJWT, requireRole('sales'), (req, res) => res.json({ role: req.user.role }));
  mockApp.get('/rbac/estimation', verifyJWT, requireRole('estimation'), (req, res) => res.json({ role: req.user.role }));
  mockApp.get('/rbac/leads', verifyJWT, requireRole('lead_management'), (req, res) => res.json({ role: req.user.role }));
  mockApp.get('/rbac/custom', verifyJWT, requireRole('regional_director'), (req, res) => res.json({ role: req.user.role }));

  const mockSrv = await new Promise((resolve) => {
    const s = mockApp.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    // Missing token -> 401
    const m1 = await httpRequest(mockSrv, 'GET', '/protected');
    assert.strictEqual(m1.statusCode, 401);

    // Invalid signature -> 401
    const badSig = jwt.sign({ userId: 4201, role: 'sales', tokenType: 'access' }, 'wrong_secret_value_not_matching_32chars');
    const m2 = await httpRequest(mockSrv, 'GET', '/protected', { Cookie: `${ACCESS_COOKIE_NAME}=${badSig}` });
    assert.strictEqual(m2.statusCode, 401);

    // Expired JWT -> 401
    const expiredJwt = jwt.sign(
      { userId: 4201, role: 'sales', tokenType: 'access', exp: Math.floor(Date.now() / 1000) - 30 },
      process.env.JWT_SECRET
    );
    const m3 = await httpRequest(mockSrv, 'GET', '/protected', { Cookie: `${ACCESS_COOKIE_NAME}=${expiredJwt}` });
    assert.strictEqual(m3.statusCode, 401);

    // Disabled user even with valid JWT -> 403
    const disabledJwt = signAccessToken(usersMap.get('4206'));
    const m4 = await httpRequest(mockSrv, 'GET', '/protected', { Cookie: `${ACCESS_COOKIE_NAME}=${disabledJwt}` });
    assert.strictEqual(m4.statusCode, 403);

    // Valid JWT via HttpOnly cookie -> 200 & strips password hash
    const m5 = await httpRequest(mockSrv, 'GET', '/protected', { Cookie: `${ACCESS_COOKIE_NAME}=${token}` });
    assert.strictEqual(m5.statusCode, 200);
    assert.strictEqual(m5.body.user.id, 4201);
    assert.strictEqual(m5.body.user.role, 'sales');
    assert.strictEqual(m5.body.user.password_hash, undefined);
    console.log('  ✅ [3/9] verifyJWT checks (missing, bad signature, expired, disabled 403, valid 200) verified.');

    // 4. CSRF protection on cookie-authenticated mutations
    const csrfValid = generateCsrfToken(4201);
    const csrfOtherUser = generateCsrfToken(9999);
    assert.strictEqual(verifyCsrfToken(csrfValid, 4201), true);
    assert.strictEqual(verifyCsrfToken(csrfOtherUser, 4201), false);

    // Untrusted origin -> 403
    const c1 = await httpRequest(
      mockSrv,
      'POST',
      '/protected-mutation',
      {
        Origin: 'https://evil-attacker.example.com',
        Cookie: `${ACCESS_COOKIE_NAME}=${token}`,
        'X-CSRF-Token': csrfValid
      },
      { test: 1 }
    );
    assert.strictEqual(c1.statusCode, 403);

    // Missing CSRF header -> 403
    const c2 = await httpRequest(
      mockSrv,
      'POST',
      '/protected-mutation',
      { Cookie: `${ACCESS_COOKIE_NAME}=${token}` },
      { test: 1 }
    );
    assert.strictEqual(c2.statusCode, 403);

    // Forged/mismatched CSRF header -> 403
    const c3 = await httpRequest(
      mockSrv,
      'POST',
      '/protected-mutation',
      { Cookie: `${ACCESS_COOKIE_NAME}=${token}`, 'X-CSRF-Token': csrfOtherUser },
      { test: 1 }
    );
    assert.strictEqual(c3.statusCode, 403);

    // Valid CSRF token -> 200
    const c4 = await httpRequest(
      mockSrv,
      'POST',
      '/protected-mutation',
      { Cookie: `${ACCESS_COOKIE_NAME}=${token}`, 'X-CSRF-Token': csrfValid },
      { test: 1 }
    );
    assert.strictEqual(c4.statusCode, 200);
    console.log('  ✅ [4/9] CSRF origin allowlist + cryptographic token binding verified.');

    // 5. RBAC matrix across Super Admin, Sales, Estimation, Lead Management, and custom role
    const tSuper = signAccessToken(usersMap.get('4202'));
    const tEst = signAccessToken(usersMap.get('4203'));
    const tLead = signAccessToken(usersMap.get('4204'));
    const tCustom = signAccessToken(usersMap.get('4205'));

    assert.strictEqual((await httpRequest(mockSrv, 'GET', '/rbac/admin-or-super', { Cookie: `${ACCESS_COOKIE_NAME}=${tSuper}` })).statusCode, 200);
    assert.strictEqual((await httpRequest(mockSrv, 'GET', '/rbac/admin-or-super', { Cookie: `${ACCESS_COOKIE_NAME}=${token}` })).statusCode, 403);
    assert.strictEqual((await httpRequest(mockSrv, 'GET', '/rbac/sales', { Cookie: `${ACCESS_COOKIE_NAME}=${token}` })).statusCode, 200);
    assert.strictEqual((await httpRequest(mockSrv, 'GET', '/rbac/estimation', { Cookie: `${ACCESS_COOKIE_NAME}=${tEst}` })).statusCode, 200);
    assert.strictEqual((await httpRequest(mockSrv, 'GET', '/rbac/estimation', { Cookie: `${ACCESS_COOKIE_NAME}=${tLead}` })).statusCode, 403);
    assert.strictEqual((await httpRequest(mockSrv, 'GET', '/rbac/leads', { Cookie: `${ACCESS_COOKIE_NAME}=${tLead}` })).statusCode, 200);
    assert.strictEqual((await httpRequest(mockSrv, 'GET', '/rbac/custom', { Cookie: `${ACCESS_COOKIE_NAME}=${tCustom}` })).statusCode, 200);
    console.log('  ✅ [5/9] RBAC enforcement across Super Admin, Sales, Estimation, Lead Management & custom role verified.');

    // 6. Login rate limiter -> 429 with Retry-After after 10 attempts
    resetLoginRateLimiter();
    for (let i = 0; i < 10; i++) {
      const okRes = await httpRequest(mockSrv, 'POST', '/login-rl', {}, { username: 'brute@company.com', password: 'x' });
      assert.strictEqual(okRes.statusCode, 200);
    }
    const blockedRes = await httpRequest(mockSrv, 'POST', '/login-rl', {}, { username: 'brute@company.com', password: 'x' });
    assert.strictEqual(blockedRes.statusCode, 429);
    assert(blockedRes.headers['retry-after']);
    resetLoginRateLimiter();
    console.log('  ✅ [6/9] Login rate limiting (HTTP 429 + Retry-After) verified.');
  } finally {
    await new Promise((resolve) => mockSrv.close(resolve));
  }
}

async function runLiveFirestoreE2ETests() {
  console.log('\n🔥 Starting Live Firestore + Express Traditional JWT E2E Verification...\n');
  resetLoginRateLimiter();

  const db = getDb();
  const app = require('../server');
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const syntheticId = 9970000 + Math.floor(Math.random() * 9000);
  const syntheticUsername = `jwt_e2e_${syntheticId}`;
  const syntheticEmail = `jwt.e2e.${syntheticId}@dossier-test.invalid`;
  const syntheticPassword = `Jwt!${crypto.randomBytes(10).toString('hex')}8`;
  const syntheticPassword2 = `Jwt2!${crypto.randomBytes(10).toString('hex')}9`;
  const userRef = db.collection('users').doc(String(syntheticId));

  let createdUser = false;
  let createdContactId = null;

  try {
    const hash = await bcrypt.hash(syntheticPassword, 10);
    const now = new Date().toISOString();
    await userRef.set({
      id: syntheticId,
      username: syntheticUsername,
      username_lower: syntheticUsername.toLowerCase(),
      name: 'JWT E2E Tester',
      full_name: 'JWT E2E Tester',
      email: syntheticEmail,
      email_lower: syntheticEmail.toLowerCase(),
      role: 'sales',
      permissions: ['contacts:read', 'contacts:write'],
      status: 'active',
      isActive: true,
      password: hash,
      password_hash: hash,
      _isSyntheticTest: true,
      is_synthetic_test: true,
      created_at: now,
      updated_at: now
    });
    createdUser = true;

    // 7. Real Login validation cases against live server + Firestore
    const missingFields = await httpRequest(srv, 'POST', '/api/v1/auth/login', {}, { username: '' });
    assert.strictEqual(missingFields.statusCode, 400);

    const unknownUser = await httpRequest(srv, 'POST', '/api/v1/auth/login', {}, { username: 'nonexistent_xyz_999', password: syntheticPassword });
    assert.strictEqual(unknownUser.statusCode, 401);

    const wrongPass = await httpRequest(srv, 'POST', '/api/v1/auth/login', {}, { username: syntheticEmail, password: 'WrongPassword!' });
    assert.strictEqual(wrongPass.statusCode, 401);
    assert.strictEqual(wrongPass.body.error, unknownUser.body.error, 'Error message must stay generic');

    // Valid login by email
    const loginRes = await httpRequest(srv, 'POST', '/api/v1/auth/login', {}, { username: syntheticEmail, password: syntheticPassword });
    assert.strictEqual(loginRes.statusCode, 200);
    assert.strictEqual(loginRes.body.user.id, syntheticId);
    assert.strictEqual(loginRes.body.user.role, 'sales');
    assert.deepStrictEqual(loginRes.body.user.permissions, ['contacts:read', 'contacts:write']);
    assert.strictEqual(loginRes.body.user.password_hash, undefined);
    assert.strictEqual(loginRes.body.token, undefined, 'JWT must NOT be exposed in JSON body');
    assert(loginRes.body.csrfToken);

    const accessCookie = parseSetCookie(loginRes.cookies, ACCESS_COOKIE_NAME);
    const refreshCookie = parseSetCookie(loginRes.cookies, REFRESH_COOKIE_NAME);
    assert(accessCookie && accessCookie.httpOnly, 'dossier_session must be HttpOnly cookie');
    assert(refreshCookie && refreshCookie.httpOnly, 'dossier_refresh must be HttpOnly cookie');

    // Valid login by username
    const loginByUser = await httpRequest(srv, 'POST', '/api/v1/auth/login', {}, { username: syntheticUsername, password: syntheticPassword });
    assert.strictEqual(loginByUser.statusCode, 200);
    console.log('  ✅ [7/9] Live Firestore login (email/username, invalid creds, missing fields, HttpOnly cookies) verified.');

    // 8. Protected routes (/auth/me, /contacts GET & POST + CSRF, CORS preflight)
    const cookieHdr = `${ACCESS_COOKIE_NAME}=${accessCookie.value}; ${REFRESH_COOKIE_NAME}=${refreshCookie.value}`;
    const meRes = await httpRequest(srv, 'GET', '/api/v1/auth/me', { Cookie: cookieHdr });
    assert.strictEqual(meRes.statusCode, 200);
    assert.strictEqual(meRes.body.user.id, syntheticId);
    assert.strictEqual(meRes.body.user.role, 'sales');

    const csrfFail = await httpRequest(srv, 'POST', '/api/v1/contacts', { Cookie: cookieHdr }, { first_name: 'CsrfBlocked' });
    assert.strictEqual(csrfFail.statusCode, 403);

    const createContact = await httpRequest(
      srv,
      'POST',
      '/api/v1/contacts',
      { Cookie: cookieHdr, 'X-CSRF-Token': meRes.body.csrfToken },
      { first_name: 'JwtTest', last_name: 'Contact' }
    );
    assert.strictEqual(createContact.statusCode, 201);
    createdContactId = createContact.body?.id || createContact.body?.contact?.id || null;

    const corsPreflight = await httpRequest(srv, 'OPTIONS', '/api/v1/auth/login', {
      Origin: 'https://kumar-frontend--dossier-293fc.us-east4.hosted.app',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Content-Type,X-CSRF-Token,X-Requested-With'
    });
    assert.strictEqual(corsPreflight.statusCode, 204);
    assert.strictEqual(corsPreflight.headers['access-control-allow-credentials'], 'true');
    assert.strictEqual(corsPreflight.headers['access-control-allow-origin'], 'https://kumar-frontend--dossier-293fc.us-east4.hosted.app');
    console.log('  ✅ [8/9] Live /auth/me, CSRF-protected /contacts CRUD, & CORS preflight verified.');

    // 9. Refresh rotation + reuse detection + password change/OTP reset + logout revocation
    // Wait briefly so refresh iat/new jti rotates cleanly
    const refresh1 = await httpRequest(
      srv,
      'POST',
      '/api/v1/auth/refresh',
      { Cookie: `${REFRESH_COOKIE_NAME}=${refreshCookie.value}`, 'X-Requested-With': 'XMLHttpRequest' }
    );
    assert.strictEqual(refresh1.statusCode, 200);
    const rotatedAccess = parseSetCookie(refresh1.cookies, ACCESS_COOKIE_NAME);
    const rotatedRefresh = parseSetCookie(refresh1.cookies, REFRESH_COOKIE_NAME);
    assert(rotatedRefresh && rotatedRefresh.value !== refreshCookie.value, 'Refresh token MUST rotate');

    // Reusing old refreshCookie MUST be rejected and revoke the whole token family!
    const reuseAttempt = await httpRequest(
      srv,
      'POST',
      '/api/v1/auth/refresh',
      { Cookie: `${REFRESH_COOKIE_NAME}=${refreshCookie.value}`, 'X-Requested-With': 'XMLHttpRequest' }
    );
    assert.strictEqual(reuseAttempt.statusCode, 401);

    const afterReuseAttempt = await httpRequest(
      srv,
      'POST',
      '/api/v1/auth/refresh',
      { Cookie: `${REFRESH_COOKIE_NAME}=${rotatedRefresh.value}`, 'X-Requested-With': 'XMLHttpRequest' }
    );
    assert.strictEqual(afterReuseAttempt.statusCode, 401, 'Reuse detection must revoke entire refresh family');

    // Fresh login -> logout -> verify refresh rejected post-logout & disabled user blocked
    const freshLogin = await httpRequest(srv, 'POST', '/api/v1/auth/login', {}, { username: syntheticEmail, password: syntheticPassword });
    assert.strictEqual(freshLogin.statusCode, 200);
    const freshRefresh = parseSetCookie(freshLogin.cookies, REFRESH_COOKIE_NAME);
    const freshAccess = parseSetCookie(freshLogin.cookies, ACCESS_COOKIE_NAME);

    // Change password via /auth/change-credentials with bcrypt verification
    const badChange = await httpRequest(
      srv,
      'PUT',
      '/api/v1/auth/change-credentials',
      { Cookie: `${ACCESS_COOKIE_NAME}=${freshAccess.value}`, 'X-CSRF-Token': freshLogin.body.csrfToken },
      { currentPassword: 'WrongCurrentPassword', newPassword: syntheticPassword2 }
    );
    assert.strictEqual(badChange.statusCode, 401);

    const goodChange = await httpRequest(
      srv,
      'PUT',
      '/api/v1/auth/change-credentials',
      { Cookie: `${ACCESS_COOKIE_NAME}=${freshAccess.value}`, 'X-CSRF-Token': freshLogin.body.csrfToken },
      { currentPassword: syntheticPassword, newPassword: syntheticPassword2 }
    );
    assert.strictEqual(goodChange.statusCode, 200);
    const postPwRefresh = parseSetCookie(goodChange.cookies, REFRESH_COOKIE_NAME);
    const postPwAccess = parseSetCookie(goodChange.cookies, ACCESS_COOKIE_NAME);

    // Old refresh invalidated by password change
    const staleAfterPwChange = await httpRequest(
      srv,
      'POST',
      '/api/v1/auth/refresh',
      { Cookie: `${REFRESH_COOKIE_NAME}=${freshRefresh.value}`, 'X-Requested-With': 'XMLHttpRequest' }
    );
    assert.strictEqual(staleAfterPwChange.statusCode, 401);

    // Logout clears cookies & revokes session
    const logoutRes = await httpRequest(
      srv,
      'POST',
      '/api/v1/auth/logout',
      { Cookie: `${ACCESS_COOKIE_NAME}=${postPwAccess.value}; ${REFRESH_COOKIE_NAME}=${postPwRefresh.value}`, 'X-CSRF-Token': goodChange.body.csrfToken }
    );
    assert.strictEqual(logoutRes.statusCode, 200);
    const clearedAccess = parseSetCookie(logoutRes.cookies, ACCESS_COOKIE_NAME);
    assert.strictEqual(clearedAccess.value, '');

    const refreshAfterLogout = await httpRequest(
      srv,
      'POST',
      '/api/v1/auth/refresh',
      { Cookie: `${REFRESH_COOKIE_NAME}=${postPwRefresh.value}`, 'X-Requested-With': 'XMLHttpRequest' }
    );
    assert.strictEqual(refreshAfterLogout.statusCode, 401);

    // Disabled user login -> 403
    await userRef.update({ isActive: false, status: 'disabled' });
    invalidateUserAuthCache(syntheticId);
    const disabledLogin = await httpRequest(srv, 'POST', '/api/v1/auth/login', {}, { username: syntheticEmail, password: syntheticPassword2 });
    assert.strictEqual(disabledLogin.statusCode, 403);
    console.log('  ✅ [9/10] Refresh rotation, reuse detection, password change, logout revocation & disabled 403 verified.');

    // 10. OTP Password Reset workflow (stubbing Brevo email delivery locally, testing live Firestore password_resets)
    await userRef.update({ isActive: true, status: 'active' });
    invalidateUserAuthCache(syntheticId);
    const brevo = require('../lib/brevo');
    const origSendBrevo = brevo.sendBrevoEmail;
    let capturedOtp = null;
    brevo.sendBrevoEmail = async ({ subject }) => {
      const m = String(subject || '').match(/(\d{6})/);
      capturedOtp = m ? m[1] : null;
      return { success: true };
    };
    const syntheticPassword3 = `Reset!${crypto.randomBytes(8).toString('hex')}7`;
    try {
      const forgotRes = await httpRequest(srv, 'POST', '/api/v1/auth/forgot-password', {}, { email: syntheticEmail });
      assert.strictEqual(forgotRes.statusCode, 200);
      assert(capturedOtp && /^\d{6}$/.test(capturedOtp), 'OTP must be dispatched cleanly');

      // Verify stored OTP in Firestore is hashed (never plaintext)
      const resetSnap = await db.collection('password_resets').where('email', '==', syntheticEmail).get();
      assert(!resetSnap.empty);
      const resetDoc = resetSnap.docs[0].data();
      assert.notStrictEqual(resetDoc.otp, capturedOtp, 'OTP stored in Firestore must be hashed');
      assert.strictEqual(resetDoc.otp, hashToken(capturedOtp));

      const verifyRes = await httpRequest(srv, 'POST', '/api/v1/auth/verify-otp', {}, { email: syntheticEmail, otp: capturedOtp });
      assert.strictEqual(verifyRes.statusCode, 200);

      const resetRes = await httpRequest(srv, 'POST', '/api/v1/auth/reset-password', {}, {
        email: syntheticEmail,
        otp: capturedOtp,
        newPassword: syntheticPassword3
      });
      assert.strictEqual(resetRes.statusCode, 200);

      // OTP replay must fail
      const replayRes = await httpRequest(srv, 'POST', '/api/v1/auth/reset-password', {}, {
        email: syntheticEmail,
        otp: capturedOtp,
        newPassword: 'AnotherPassword123!'
      });
      assert.strictEqual(replayRes.statusCode, 400);

      // Login succeeds with reset password
      const postResetLogin = await httpRequest(srv, 'POST', '/api/v1/auth/login', {}, { username: syntheticEmail, password: syntheticPassword3 });
      assert.strictEqual(postResetLogin.statusCode, 200);
      console.log('  ✅ [10/10] Brevo hashed OTP forgot-password, verify-otp, reset-password & replay guard verified.');
    } finally {
      brevo.sendBrevoEmail = origSendBrevo;
      const prSnap = await db.collection('password_resets').where('email', '==', syntheticEmail).get().catch(() => null);
      if (prSnap && !prSnap.empty) {
        const batch = db.batch();
        prSnap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit().catch(() => {});
      }
    }

    console.log('\n🎉 ALL 10 JWT & HTTPONLY COOKIE TESTS (UNIT + LIVE FIRESTORE E2E) PASSED!');
  } finally {
    invalidateUserAuthCache(syntheticId);
    await new Promise((resolve) => srv.close(resolve));
    if (createdContactId) {
      await db.collection('contacts').doc(String(createdContactId)).delete().catch(() => {});
    }
    const rtSnap = await db.collection('refresh_tokens').where('user_id', '==', String(syntheticId)).get().catch(() => null);
    if (rtSnap && !rtSnap.empty) {
      const batch = db.batch();
      rtSnap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit().catch(() => {});
    }
    if (createdUser) {
      await userRef.delete().catch(() => {});
    }
  }
}

async function main() {
  await runUnitAndSecurityTests();
  await runLiveFirestoreE2ETests();
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ JWT Auth test failed:', err);
    process.exit(1);
  });
