/**
 * Firestore Schema Verification Script (`npm run firebase:check`)
 *
 * Verifies that all expected `_schema` sample documents exist in Cloud Firestore
 * and carry valid `_isSchemaSample: true` initialization markers.
 */

const { initFirebase, getProjectId } = require('../config/firebase');
const { listExpectedDocumentTargets } = require('../schemas');

async function checkDatabase() {
  console.log('============================================================');
  console.log('  Dossier Firestore Schema Verification (`firebase:check`)');
  console.log('============================================================');

  const { db } = initFirebase();
  const projectId = getProjectId();
  console.log(`Checking Project: ${projectId}\n`);

  const targets = listExpectedDocumentTargets(db);
  let missingCount = 0;
  const missingPaths = [];
  const results = [];

  for (const target of targets) {
    const snap = await target.ref.get();
    if (!snap.exists) {
      console.log(`  [MISSING] ${target.path}`);
      missingCount++;
      missingPaths.push(target.path);
      results.push({ path: target.path, status: 'MISSING' });
    } else {
      const data = snap.data() || {};
      const validMarker = data._isSchemaSample === true && data._schemaSystem === 'dossier-firebase-init';
      if (validMarker) {
        console.log(`  [PASS]    ${target.path} (v${data._schemaVersion || '1.0'})`);
        results.push({ path: target.path, status: 'PASS', version: data._schemaVersion || '1.0' });
      } else {
        console.log(`  [WARN]    ${target.path} exists but lacks schema sample marker`);
        missingCount++;
        missingPaths.push(target.path);
        results.push({ path: target.path, status: 'WARN_INVALID_MARKER' });
      }
    }
  }

  console.log('\n============================================================');
  if (missingCount === 0) {
    console.log(`VERIFIED: All ${targets.length}/${targets.length} sample schema documents exist.`);
  } else {
    console.log(`INCOMPLETE: ${missingCount} expected schema document(s) missing. Run \`npm run firebase:init\`.`);
  }

  return {
    projectId,
    verified: missingCount === 0,
    totalTargets: targets.length,
    missingCount,
    missingPaths,
    results
  };
}

if (require.main === module) {
  checkDatabase()
    .then((summary) => {
      process.exit(summary.verified ? 0 : 1);
    })
    .catch((err) => {
      console.error('\n[ERROR] Schema check failed:', err.message);
      process.exit(1);
    });
}

module.exports = { checkDatabase };
