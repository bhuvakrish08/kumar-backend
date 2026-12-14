/**
 * Firebase & Cloud Run Readiness Verification Suite
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
process.env.CORS_ORIGIN = [
  process.env.CORS_ORIGIN || '',
  'https://dossier-app.hosted.app',
  'https://kumar-frontend--dossier-293fc.us-east4.hosted.app'
].filter(Boolean).join(',');
const assert = require('assert');
const http = require('http');

const { getFirebaseStatus } = require('../config/firebase');
const { getDbEngine } = require('../src/services/dbEngine');
const {
  validateFile,
  buildStoragePath,
  deleteFile,
  MAX_UPLOAD_BYTES
} = require('../src/services/storageService');
const { buildContactSearchTokens, contactMatchesQuery } = require('../src/services/firestore/firestoreService');
const { requireAuth, requireRole } = require('../middleware/authMiddleware');
const app = require('../server');

function httpRequest(server, method, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      { hostname: '127.0.0.1', port: addr.port, path: reqPath, method, headers },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          let parsed = body;
          try { parsed = JSON.parse(body); } catch {}
          resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function runReadinessTests() {
  console.log('🔥 Starting Firebase & Cloud Run Readiness Verification Suite...\n');
  let passed = 0;

  const status = getFirebaseStatus();
  assert(typeof status.configured === 'boolean', 'Firebase status configured flag missing');
  assert(typeof status.emulatorMode === 'boolean', 'Firebase status emulatorMode flag missing');
  console.log('  ✅ [1/8] Firebase Admin singleton status module verified.');
  passed++;

  const originalEngine = process.env.DB_ENGINE;
  process.env.DB_ENGINE = 'firestore';
  assert.strictEqual(getDbEngine(), 'firestore', 'Expected firestore engine when DB_ENGINE=firestore');
  process.env.DB_ENGINE = 'mysql';
  assert.strictEqual(getDbEngine(), 'mysql', 'Expected mysql engine when DB_ENGINE=mysql');
  if (originalEngine !== undefined) process.env.DB_ENGINE = originalEngine;
  else delete process.env.DB_ENGINE;
  console.log('  ✅ [2/8] Dual-engine DB selector (firestore / mysql) verified.');
  passed++;

  const jpegRes = validateFile({ originalname: 'avatar.jpg', mimetype: 'image/jpeg', size: 1024 });
  assert.strictEqual(jpegRes.mimetype, 'image/jpeg');

  const pdfRes = validateFile({ originalname: 'contract.pdf', mimetype: 'application/pdf', size: 2048 }, { allowPdf: true });
  assert.strictEqual(pdfRes.mimetype, 'application/pdf');

  let blockedExe = false;
  try {
    validateFile({ originalname: 'malware.exe', mimetype: 'application/x-msdownload', size: 100 }, { allowPdf: true });
  } catch {
    blockedExe = true;
  }
  assert(blockedExe, 'Security failure: executable upload was not rejected');

  let blockedOversize = false;
  try {
    validateFile({ originalname: 'huge.png', mimetype: 'image/png', size: MAX_UPLOAD_BYTES + 1 });
  } catch {
    blockedOversize = true;
  }
  assert(blockedOversize, 'Validation failure: oversized upload was not rejected');
  console.log('  ✅ [3/8] Storage validation (JPEG/PDF allowed, .exe & >10MB blocked) verified.');
  passed++;

  const p = buildStoragePath({ userId: '155', category: 'contacts', entityId: '42', originalname: 'John Photo (1).png', ext: '.png' });
  assert(p.startsWith('users/155/contacts/42/'), `Unexpected storage path: ${p}`);
  assert(!p.includes(' '), 'Storage path contains unsanitized whitespace');

  let crossUserBlocked = false;
  try {
    await deleteFile('users/155/contacts/42/secret.png', '999');
  } catch (err) {
    if (err.message.includes('Unauthorized')) crossUserBlocked = true;
  }
  assert(crossUserBlocked, 'Security failure: cross-tenant storage delete was not blocked');
  console.log('  ✅ [4/8] Owner-scoped Storage path generation & cross-tenant delete block verified.');
  passed++;

  let statusAssigned = 0;
  let nextCalled = false;
  await requireAuth(
    { cookies: {}, headers: {} },
    { status: (s) => { statusAssigned = s; return { json: () => {} }; }, clearCookie: () => {} },
    () => { nextCalled = true; }
  );
  assert.strictEqual(statusAssigned, 401);
  assert.strictEqual(nextCalled, false);

  let rbacStatus = 0;
  requireRole('owner')(
    { user: { id: 1, role: 'demo', is_demo_account: true } },
    { status: (s) => { rbacStatus = s; return { json: () => {} }; } },
    () => {}
  );
  assert.strictEqual(rbacStatus, 403);
  console.log('  ✅ [5/8] Firebase Bearer 401 guard and separated RBAC 403 enforcement verified.');
  passed++;

  const tokens = buildContactSearchTokens({
    first_name: 'Marcus',
    last_name: 'Vance',
    company_name: 'Apex Ventures',
    job_title: 'Technology Investor',
    met_context: 'Flight from California'
  });
  assert(tokens.includes('marcus') && tokens.includes('california') && tokens.includes('investor'));
  assert(contactMatchesQuery({ first_name: 'Marcus', met_context: 'California flight' }, 'california'));
  assert(!contactMatchesQuery({ first_name: 'Marcus', met_context: 'California flight' }, 'tokyo'));
  console.log('  ✅ [6/8] Firestore denormalized search tokens & query filter verified.');
  passed++;

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const healthRes = await httpRequest(server, 'GET', '/health', { Origin: 'https://dossier-app.hosted.app' });
    assert([200, 503].includes(healthRes.statusCode), `Unexpected /health code: ${healthRes.statusCode}`);
    assert(healthRes.body && healthRes.body.databaseEngine, 'Health payload missing databaseEngine');
    assert.strictEqual(healthRes.headers['access-control-allow-origin'], 'https://dossier-app.hosted.app');
    console.log(`  ✅ [7/8] /health endpoint (engine=${healthRes.body.databaseEngine}) & Firebase CORS header verified.`);
    passed++;

    const unauthContacts = await httpRequest(server, 'GET', '/api/v1/contacts');
    assert.strictEqual(unauthContacts.statusCode, 401, 'Unauthenticated /api/v1/contacts must return 401');
    console.log('  ✅ [8/8] Live Express server rejected unauthenticated /api/v1/contacts with HTTP 401.');
    passed++;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log(`\n🎉 ALL ${passed}/8 FIREBASE & CLOUD RUN READINESS TESTS PASSED!`);
  process.exit(0);
}

runReadinessTests().catch((err) => {
  console.error('❌ Readiness test failed:', err);
  process.exit(1);
});
