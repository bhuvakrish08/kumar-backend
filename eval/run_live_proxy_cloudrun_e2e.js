/**
 * Live Integration Verification: Next.js Same-Origin Proxy <-> Live Cloud Run Backend
 *
 * Tests the REAL built Next.js production server (`next start` -> `/api/v1/[...path]/route.js`)
 * forwarding directly to LIVE Cloud Run (`https://kumar-backend-820425633351.europe-west1.run.app`)
 * and real Cloud Firestore (`dossier-293fc`) using an isolated synthetic test account.
 *
 * - Simulates a persistent browser cookie jar adhering to HttpOnly / SameSite / Path rules.
 * - Verifies HTTPS edge TLS cookie behavior (`x-forwarded-proto: https` -> HttpOnly; Secure; SameSite=Lax).
 * - Cleans up synthetic Firestore user, synthetic contact, and refresh tokens in `finally`.
 * - Never prints passwords, JWT tokens, cookies, or refresh tokens.
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');
const bcrypt = require('bcryptjs');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { getDb } = require('../config/firebase');

const CLOUD_RUN_URL = 'https://kumar-backend-820425633351.europe-west1.run.app';
const NEXT_PORT = 3098;
const APP_ORIGIN = 'https://kumar-frontend--dossier-293fc.us-east4.hosted.app';

function parseSetCookieAttributes(raw) {
  const parts = String(raw || '').split(';').map((s) => s.trim());
  const eq = parts[0].indexOf('=');
  const name = eq > 0 ? parts[0].slice(0, eq).trim() : '';
  const value = eq > 0 ? parts[0].slice(eq + 1) : '';
  const attrs = parts.slice(1).map((a) => a.toLowerCase());
  const pathAttr = (parts.slice(1).find((a) => a.toLowerCase().startsWith('path=')) || '').split('=')[1] || '/';
  const maxAgeAttr = (parts.slice(1).find((a) => a.toLowerCase().startsWith('max-age=')) || '').split('=')[1] || null;
  const sameSiteAttr = (parts.slice(1).find((a) => a.toLowerCase().startsWith('samesite=')) || '').split('=')[1] || '';

  return {
    name,
    value,
    httpOnly: attrs.includes('httponly'),
    secure: attrs.includes('secure'),
    sameSite: sameSiteAttr.toLowerCase(),
    path: pathAttr,
    maxAge: maxAgeAttr !== null ? Number(maxAgeAttr) : null,
    hasDomain: attrs.some((a) => a.startsWith('domain='))
  };
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }
  storeFromResponse(res) {
    const rawList = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    const parsedList = [];
    for (const raw of rawList) {
      const parsed = parseSetCookieAttributes(raw);
      parsedList.push(parsed);
      if (!parsed.value || parsed.maxAge === 0) {
        this.cookies.delete(parsed.name);
      } else {
        this.cookies.set(parsed.name, parsed);
      }
    }
    return parsedList;
  }
  headerForPath(reqPath) {
    const out = [];
    for (const c of this.cookies.values()) {
      if (reqPath.startsWith(c.path || '/')) {
        out.push(`${c.name}=${c.value}`);
      }
    }
    return out.join('; ');
  }
}

async function waitForServer(url, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.status > 0) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore' });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {}
}

async function runLiveIntegration() {
  if (!process.argv.includes('--execute-live')) {
    console.log('ℹ️ Pass --execute-live to run the live Next.js proxy <-> Cloud Run E2E verification.');
    process.exit(0);
  }

  console.log('🌐 Starting LIVE Next.js Same-Origin Proxy <-> Cloud Run Verification...\n');

  const db = getDb();
  const nextProc = spawn(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['next', 'start', '-p', String(NEXT_PORT), '-H', '127.0.0.1'],
    {
      cwd: path.resolve(__dirname, '../../frontend'),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        BACKEND_API_URL: CLOUD_RUN_URL,
        NEXT_PUBLIC_API_URL: CLOUD_RUN_URL
      },
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  const syntheticId = 9940000 + Math.floor(Math.random() * 9000);
  const syntheticUsername = `live_proxy_${syntheticId}`;
  const syntheticEmail = `live.proxy.${syntheticId}@dossier-test.invalid`;
  const syntheticPassword = `Lp!${crypto.randomBytes(10).toString('hex')}9`;
  const userRef = db.collection('users').doc(String(syntheticId));

  let createdUser = false;
  let createdContactId = null;

  try {
    await waitForServer(`http://127.0.0.1:${NEXT_PORT}/`);
    console.log('  ✅ [1/8] Built Next.js production server booted cleanly with proxy -> Cloud Run.');

    const hash = await bcrypt.hash(syntheticPassword, 10);
    const now = new Date().toISOString();
    await userRef.set({
      id: syntheticId,
      username: syntheticUsername,
      username_lower: syntheticUsername.toLowerCase(),
      name: 'Live Proxy E2E',
      full_name: 'Live Proxy E2E',
      email: syntheticEmail,
      email_lower: syntheticEmail,
      role: 'owner',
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

    const base = `http://127.0.0.1:${NEXT_PORT}`;
    const jar = new CookieJar();

    // 2. Wrong password rejected by live Cloud Run bcrypt comparison (401)
    const badLogin = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: APP_ORIGIN },
      body: JSON.stringify({ username: syntheticEmail, password: 'WrongPassword123!' })
    });
    assert.strictEqual(badLogin.status, 401);

    // 3. Valid login via proxy with x-forwarded-proto: https (simulating App Hosting TLS termination)
    const loginRes = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: APP_ORIGIN,
        'X-Forwarded-Proto': 'https'
      },
      body: JSON.stringify({ username: syntheticEmail, password: syntheticPassword })
    });
    assert.strictEqual(loginRes.status, 200, `Expected 200 on live Cloud Run login, got ${loginRes.status}`);
    const loginBody = await loginRes.json();
    assert.strictEqual(loginBody.user.id, syntheticId);
    assert.strictEqual(loginBody.user.role, 'owner');
    assert.strictEqual(loginBody.token, undefined, 'JWT must NOT appear in JSON body');
    assert(loginBody.csrfToken, 'Expected in-memory CSRF token');

    const stored = jar.storeFromResponse(loginRes);
    assert.strictEqual(stored.length, 2, 'Both dossier_session & dossier_refresh Set-Cookie headers must be preserved');
    const sessionCookie = stored.find((c) => c.name === 'dossier_session');
    const refreshCookie = stored.find((c) => c.name === 'dossier_refresh');
    assert(sessionCookie && sessionCookie.httpOnly && sessionCookie.secure && sessionCookie.sameSite === 'lax' && sessionCookie.path === '/' && !sessionCookie.hasDomain);
    assert(refreshCookie && refreshCookie.httpOnly && refreshCookie.secure && refreshCookie.sameSite === 'lax' && refreshCookie.path === '/api/v1/auth' && !refreshCookie.hasDomain);
    console.log('  ✅ [2/8] Live Cloud Run POST /auth/login (bcrypt + JWT) & first-party HTTPS cookie attributes verified.');

    // 4. Verify GET /api/v1/auth/me with cookie jar
    const meRes = await fetch(`${base}/api/v1/auth/me`, {
      headers: { Cookie: jar.headerForPath('/api/v1/auth/me'), Origin: APP_ORIGIN }
    });
    assert.strictEqual(meRes.status, 200, `Expected 200 on /auth/me, got ${meRes.status}`);
    const meBody = await meRes.json();
    assert.strictEqual(meBody.user.id, syntheticId);
    assert.strictEqual(meBody.user.role, 'owner');
    assert.deepStrictEqual(meBody.user.permissions, ['contacts:read', 'contacts:write']);
    assert(meBody.csrfToken);
    console.log('  ✅ [3/8] Live GET /api/v1/auth/me returned trusted Firestore profile via first-party cookie.');

    // 5. Verify protected CRM GET routes (/contacts, /sources, /commitments)
    for (const ep of ['/api/v1/contacts', '/api/v1/sources', '/api/v1/commitments']) {
      const r = await fetch(`${base}${ep}`, {
        headers: { Cookie: jar.headerForPath(ep), Origin: APP_ORIGIN }
      });
      assert.strictEqual(r.status, 200, `Expected 200 on ${ep}, got ${r.status}`);
    }
    console.log('  ✅ [4/8] Protected GET /contacts, /sources, and /commitments all returned HTTP 200 via proxy.');

    // 6. Verify CSRF protection forwarding (missing X-CSRF-Token -> 403; valid X-CSRF-Token -> 201)
    const csrfFail = await fetch(`${base}/api/v1/contacts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: APP_ORIGIN,
        Cookie: jar.headerForPath('/api/v1/contacts')
      },
      body: JSON.stringify({ first_name: 'CsrfBlocked' })
    });
    assert.strictEqual(csrfFail.status, 403);

    const createOk = await fetch(`${base}/api/v1/contacts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: APP_ORIGIN,
        Cookie: jar.headerForPath('/api/v1/contacts'),
        'X-CSRF-Token': meBody.csrfToken,
        'X-Requested-With': 'XMLHttpRequest'
      },
      body: JSON.stringify({ first_name: 'LiveProxyTest', last_name: 'Contact' })
    });
    assert.strictEqual(createOk.status, 201);
    const createdContactJson = await createOk.json();
    createdContactId = createdContactJson?.id || createdContactJson?.contact?.id || null;
    console.log('  ✅ [5/8] CSRF header forwarding & state-changing mutation protection (403/201) verified on live Cloud Run.');

    // 7. Simulate browser reload (memory csrfToken cleared -> restore via GET /auth/me + cookie jar) & /auth/refresh rotation
    const reloadMe = await fetch(`${base}/api/v1/auth/me`, {
      headers: { Cookie: jar.headerForPath('/api/v1/auth/me'), Origin: APP_ORIGIN }
    });
    assert.strictEqual(reloadMe.status, 200);
    const reloadJson = await reloadMe.json();
    assert.strictEqual(reloadJson.user.id, syntheticId);

    const refreshRes = await fetch(`${base}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: {
        Cookie: jar.headerForPath('/api/v1/auth/refresh'),
        Origin: APP_ORIGIN,
        'X-Forwarded-Proto': 'https',
        'X-Requested-With': 'XMLHttpRequest',
        'X-CSRF-Token': reloadJson.csrfToken
      }
    });
    assert.strictEqual(refreshRes.status, 200);
    const rotated = jar.storeFromResponse(refreshRes);
    assert.strictEqual(rotated.length, 2);
    console.log('  ✅ [6/8] Simulated refresh session restoration & POST /auth/refresh cookie rotation verified.');

    // 8. Logout & post-logout 401 check
    const logoutRes = await fetch(`${base}/api/v1/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: jar.headerForPath('/api/v1/auth/logout'),
        Origin: APP_ORIGIN,
        'X-Forwarded-Proto': 'https',
        'X-Requested-With': 'XMLHttpRequest',
        'X-CSRF-Token': reloadJson.csrfToken
      }
    });
    assert.strictEqual(logoutRes.status, 200);
    const cleared = jar.storeFromResponse(logoutRes);
    assert(cleared.some((c) => c.name === 'dossier_session' && !c.value));
    console.log('  ✅ [7/8] Live POST /auth/logout cleared cookies & revoked refresh session.');

    const postMe = await fetch(`${base}/api/v1/auth/me`, {
      headers: { Cookie: jar.headerForPath('/api/v1/auth/me'), Origin: APP_ORIGIN }
    });
    const postContacts = await fetch(`${base}/api/v1/contacts`, {
      headers: { Cookie: jar.headerForPath('/api/v1/contacts'), Origin: APP_ORIGIN }
    });
    assert.strictEqual(postMe.status, 401);
    assert.strictEqual(postContacts.status, 401);
    console.log('  ✅ [8/8] Subsequent protected API calls returned HTTP 401 after logout.');

    console.log('\n🎉 ALL 8 LIVE PROXY <-> CLOUD RUN INTEGRATION CHECKS PASSED!');
  } finally {
    killProcessTree(nextProc);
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

runLiveIntegration()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Live proxy integration test failed:', err);
    process.exit(1);
  });
