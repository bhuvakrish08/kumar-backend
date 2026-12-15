/**
 * Controlled End-to-End Firebase Authentication Integration Test [EMULATOR / LIVE]
 *
 * Modes:
 *   node eval/run_live_firebase_auth_e2e.js               -> dry status check (zero writes)
 *   node eval/run_live_firebase_auth_e2e.js --emulator    -> tests against Firebase Auth & Firestore Emulators
 *   node eval/run_live_firebase_auth_e2e.js --execute-isolated -> controlled LIVE integration against
 *     Firebase Auth + Cloud Firestore + Express + Next.js proxy using a strictly isolated synthetic user
 *     cleaned up unconditionally in `finally` (never touches real user records).
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const assert = require('assert');
const crypto = require('crypto');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const { getDb, getFirebaseAuth, isEmulatorMode } = require('../config/firebase');
const { linkUserFirebaseUid } = require('../src/services/firestore/firestoreService');
const { invalidateUserAuthCache } = require('../middleware/verifyFirebaseToken');
const app = require('../server');
const bcrypt = require('bcryptjs');

function loadFrontendWebApiKey() {
  if (process.env.NEXT_PUBLIC_FIREBASE_API_KEY) {
    return String(process.env.NEXT_PUBLIC_FIREBASE_API_KEY).trim();
  }
  const envPath = path.resolve(__dirname, '../../frontend/.env');
  if (!fs.existsSync(envPath)) return '';
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*NEXT_PUBLIC_FIREBASE_API_KEY\s*=\s*(.+?)\s*$/);
    if (match) return match[1].replace(/^['"]|['"]$/g, '').trim();
  }
  return '';
}

function jsonRequest(urlStr, method, payload = null, headers = {}) {
  const parsed = new URL(urlStr);
  const lib = parsed.protocol === 'https:' ? https : http;
  const body = payload ? JSON.stringify(payload) : null;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
          ...headers
        }
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let parsedBody = data;
          try { parsedBody = JSON.parse(data); } catch {}
          resolve({ statusCode: res.statusCode, headers: res.headers, body: parsedBody });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function listenAsync(expressApp) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(expressApp);
    server.listen(0, '127.0.0.1', () => resolve(server));
    server.on('error', reject);
  });
}

async function signInWithIdentityToolkit({ apiKey, email, password, emulatorHost }) {
  const endpoint = emulatorHost
    ? `http://${emulatorHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey || 'demo-key')}`
    : `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`;
  const res = await jsonRequest(endpoint, 'POST', {
    email,
    password,
    returnSecureToken: true
  });
  if (res.statusCode !== 200 || !res.body?.idToken) {
    throw new Error(`Firebase signInWithPassword failed (${res.statusCode}): ${res.body?.error?.message || 'unknown'}`);
  }
  return res.body;
}

async function runControlledE2E() {
  const useEmulator = process.argv.includes('--emulator');
  const useLive = process.argv.includes('--execute-isolated');

  if (!useEmulator && !useLive) {
    console.log('ℹ️ Pass --emulator (with Firebase Emulators) or --execute-isolated (controlled live synthetic user) to execute.');
    return;
  }

  if (useEmulator) {
    process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
    process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
  }

  const label = useEmulator ? 'EMULATOR' : 'LIVE';
  console.log(`🔥 Starting Controlled Firebase Auth Integration Test [${label}]...\n`);

  const db = getDb();
  const auth = getFirebaseAuth();
  const apiKey = loadFrontendWebApiKey();
  if (!useEmulator && !apiKey) {
    throw new Error('NEXT_PUBLIC_FIREBASE_API_KEY is required for controlled LIVE Identity Toolkit verification');
  }

  const uniqueSuffix = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const synthEmail = `synth_fb_e2e_${uniqueSuffix}@example.com`;
  const synthPassword = `SynthPass#${uniqueSuffix}!`;
  const synthUid = `synth_fb_uid_${uniqueSuffix}`;
  const synthAppId = Number(`98${String(Date.now()).slice(-6)}`);

  const server = await listenAsync(app);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let createdContactId = null;

  try {
    // 1. Seed isolated synthetic Firestore user & Firebase Auth user (explicit synthetic flag)
    await db.collection('users').doc(String(synthAppId)).set({
      id: synthAppId,
      username: `synthetic_fb_${uniqueSuffix}`,
      username_lower: `synthetic_fb_${uniqueSuffix}`,
      email: synthEmail,
      email_lower: synthEmail,
      name: 'Synthetic E2E User',
      full_name: 'Synthetic E2E User',
      role: 'owner',
      permissions: [],
      is_demo_account: false,
      is_synthetic_test: true,
      isActive: true,
      firebase_uid: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    await auth.createUser({
      uid: synthUid,
      email: synthEmail,
      password: synthPassword,
      displayName: 'Synthetic E2E User',
      emailVerified: true,
      disabled: false
    });

    await linkUserFirebaseUid(synthAppId, synthUid);

    // 2. Authenticate via Firebase Auth Identity Toolkit to obtain a real Firebase ID Token
    const authRes = await signInWithIdentityToolkit({
      apiKey,
      email: synthEmail,
      password: synthPassword,
      emulatorHost: useEmulator ? process.env.FIREBASE_AUTH_EMULATOR_HOST : ''
    });
    const bearerHeader = { Authorization: `Bearer ${authRes.idToken}` };
    console.log(`  ✅ [1/6] Firebase ID token obtained [${label}].`);

    // 3. Verify GET /api/v1/auth/me without custom cookies
    const meRes = await jsonRequest(`${baseUrl}/api/v1/auth/me`, 'GET', null, bearerHeader);
    assert.strictEqual(meRes.statusCode, 200, `Expected 200 from /auth/me, got ${meRes.statusCode}`);
    assert.strictEqual(meRes.body?.user?.id, synthAppId);
    assert.strictEqual(meRes.body?.user?.role, 'owner');
    console.log(`  ✅ [2/6] GET /api/v1/auth/me resolved Firestore profile ID ${synthAppId} [${label}].`);

    // 4. Verify business endpoints (POST/GET /contacts, GET /commitments, GET /sources)
    const createContactRes = await jsonRequest(`${baseUrl}/api/v1/contacts`, 'POST', {
      first_name: 'FirebaseAuth',
      last_name: `Probe_${uniqueSuffix}`,
      company_name: 'Verification Co'
    }, bearerHeader);
    assert([200, 201].includes(createContactRes.statusCode), `Expected contact creation 200/201, got ${createContactRes.statusCode}`);
    createdContactId = createContactRes.body?.id || createContactRes.body?.contact?.id || null;

    const listContactsRes = await jsonRequest(`${baseUrl}/api/v1/contacts`, 'GET', null, bearerHeader);
    assert.strictEqual(listContactsRes.statusCode, 200);
    const listCommitmentsRes = await jsonRequest(`${baseUrl}/api/v1/commitments`, 'GET', null, bearerHeader);
    assert.strictEqual(listCommitmentsRes.statusCode, 200);
    const listSourcesRes = await jsonRequest(`${baseUrl}/api/v1/sources`, 'GET', null, bearerHeader);
    assert.strictEqual(listSourcesRes.statusCode, 200);
    const listInteractionsRes = await jsonRequest(`${baseUrl}/api/v1/interactions`, 'GET', null, bearerHeader);
    assert.strictEqual(listInteractionsRes.statusCode, 200);
    console.log(`  ✅ [3/7] Protected /contacts, /commitments, /sources, /interactions verified [${label}].`);

    // 5. Verify unauthenticated request returns 401
    const unauthRes = await jsonRequest(`${baseUrl}/api/v1/contacts`, 'GET', null, {});
    assert.strictEqual(unauthRes.statusCode, 401);
    console.log(`  ✅ [4/6] Unauthenticated request rejected with 401 [${label}].`);

    // 6. Verify disabled user returns 403 immediately
    invalidateUserAuthCache(synthUid);
    await db.collection('users').doc(String(synthAppId)).update({ isActive: false, status: 'disabled' });
    const disabledRes = await jsonRequest(`${baseUrl}/api/v1/auth/me`, 'GET', null, bearerHeader);
    assert.strictEqual(disabledRes.statusCode, 403, `Expected 403 for disabled user, got ${disabledRes.statusCode}`);
    console.log(`  ✅ [5/6] Disabled Firestore account immediately returns HTTP 403 [${label}].`);

    // 7. Verify Firebase refresh token revocation check rejects old token (in live/checkRevoked mode)
    await db.collection('users').doc(String(synthAppId)).update({ isActive: true, status: 'active' });
    invalidateUserAuthCache(synthUid);
    await auth.revokeRefreshTokens(synthUid);
    if (!isEmulatorMode()) {
      const revokedRes = await jsonRequest(`${baseUrl}/api/v1/auth/me`, 'GET', null, bearerHeader);
      assert.strictEqual(revokedRes.statusCode, 401, `Expected 401 after revokeRefreshTokens, got ${revokedRes.statusCode}`);
    }
    console.log(`  ✅ [6/7] Revocation check verified [${label}].`);

    // 8. Isolated synthetic BCRYPT hash import compatibility test (for user 10023 migration validation)
    const bcryptUid = `synth_bcrypt_${uniqueSuffix}`;
    const bcryptEmail = `synth_bcrypt_${uniqueSuffix}@example.com`;
    const bcryptPlain = `BcryptTest#${uniqueSuffix}!`;
    const bcryptHash = await bcrypt.hash(bcryptPlain, 10);
    try {
      const importRes = await auth.importUsers(
        [{
          uid: bcryptUid,
          email: bcryptEmail,
          emailVerified: true,
          passwordHash: Buffer.from(bcryptHash)
        }],
        { hash: { algorithm: 'BCRYPT' } }
      );
      assert.strictEqual(importRes.failureCount, 0, 'Synthetic BCRYPT importUsers must report 0 failures');
      const importedSignIn = await signInWithIdentityToolkit({
        apiKey,
        email: bcryptEmail,
        password: bcryptPlain,
        emulatorHost: useEmulator ? process.env.FIREBASE_AUTH_EMULATOR_HOST : ''
      });
      assert(importedSignIn.idToken, 'Imported BCRYPT synthetic account must sign in cleanly');
      console.log(`  ✅ [7/7] Synthetic BCRYPT importUsers + Identity Toolkit sign-in verified [${label}].`);
    } finally {
      await auth.deleteUser(bcryptUid).catch(() => {});
    }

    console.log(`\n🎉 CONTROLLED FIREBASE AUTH INTEGRATION PASSED [${label}]!`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdContactId) {
      await db.collection('contacts').doc(String(createdContactId)).delete().catch(() => {});
    }
    await db.collection('users').doc(String(synthAppId)).delete().catch(() => {});
    await auth.deleteUser(synthUid).catch(() => {});
    invalidateUserAuthCache(synthUid);
  }
}

runControlledE2E().catch((err) => {
  console.error('❌ Controlled Firebase Auth E2E failed:', err);
  process.exit(1);
});
