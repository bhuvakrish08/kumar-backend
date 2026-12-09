/**
 * Firestore Schema-Only Database Initializer (`npm run firebase:init`)
 *
 * Safety guarantees:
 * - Creates 1 clearly identifiable `_schema` sample document per root collection and subcollection
 * - Never overwrites existing non-schema / real application documents
 * - Never deletes existing application records
 * - Preserves `_isSchemaSample: true` and `_schemaSystem: 'dossier-firebase-init'` metadata
 * - Safe and idempotent across repeated runs (skips up-to-date `_schema` docs; upgrades stale schema versions)
 */

const { initFirebase, getProjectId, isEmulatorConfigured } = require('../config/firebase');
const { listExpectedDocumentTargets } = require('../schemas');

async function initializeDatabase({
  dryRun = process.argv.includes('--dry-run'),
  forceSchema = process.argv.includes('--force-schema')
} = {}) {
  console.log('============================================================');
  console.log('  Dossier Firestore Schema Initialization');
  console.log('============================================================');

  if (dryRun) {
    console.log('Mode: DRY RUN (validating schema modules without writing to Firestore)\n');
    const makeDocRef = (docPath) => ({
      path: docPath,
      collection: (subCol) => ({
        doc: (subId) => makeDocRef(`${docPath}/${subCol}/${subId}`)
      })
    });
    const fakeDb = {
      collection: (col) => ({
        doc: (id) => makeDocRef(`${col}/${id}`)
      })
    };
    const fakeTimestamp = {
      now: () => new Date().toISOString(),
      fromDate: (d) => d.toISOString()
    };

    const targets = listExpectedDocumentTargets(fakeDb);
    const paths = [];
    for (const target of targets) {
      const sampleDoc = target.schema.buildSampleDocument({ db: fakeDb, Timestamp: fakeTimestamp });
      paths.push(target.path);
      console.log(`  [DRY RUN] Validated ${target.path} (${Object.keys(sampleDoc).length} fields)`);
    }
    console.log(`\nDRY RUN complete: ${targets.length} schema templates validated.`);
    return {
      dryRun: true,
      totalTargets: targets.length,
      paths
    };
  }

  const { admin, db } = initFirebase();
  const projectId = getProjectId();
  const Timestamp = admin.firestore.Timestamp;

  console.log(`Target Project : ${projectId}`);
  console.log(`Connection Mode: ${isEmulatorConfigured() ? 'Local Firestore Emulator' : 'Google Cloud Firestore'}\n`);

  const targets = listExpectedDocumentTargets(db);
  let createdCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;
  let skippedProtected = 0;

  for (const target of targets) {
    const sampleDoc = target.schema.buildSampleDocument({ db, Timestamp });
    const existingSnap = await target.ref.get();

    if (existingSnap.exists) {
      const existingData = existingSnap.data() || {};
      const isValidSample =
        existingData._isSchemaSample === true &&
        existingData._schemaSystem === 'dossier-firebase-init';

      if (!isValidSample) {
        skippedProtected++;
        console.warn(`  [SKIPPED] ${target.path} exists without schema markers — refusing to overwrite real document.`);
        continue;
      }

      if (!forceSchema && existingData._schemaVersion === sampleDoc._schemaVersion) {
        unchangedCount++;
        console.log(`  [EXISTS]  ${target.path} already initialized (v${existingData._schemaVersion})`);
        continue;
      }

      await target.ref.set(sampleDoc);
      updatedCount++;
      console.log(`  [UPGRADE] ${target.path} (${existingData._schemaVersion || '1.0'} -> v${sampleDoc._schemaVersion})`);
    } else {
      await target.ref.set(sampleDoc);
      createdCount++;
      console.log(`  [OK]      Initialized ${target.path} (${Object.keys(sampleDoc).length} fields, v${sampleDoc._schemaVersion})`);
    }
  }

  console.log('\n============================================================');
  console.log(
    `Initialization complete: ${createdCount} created, ${updatedCount} upgraded, ${unchangedCount} unchanged, ${skippedProtected} protected-skipped.`
  );
  console.log('Next step: run `npm run firebase:check` to verify all collections.');
  console.log('============================================================');

  return {
    dryRun: false,
    projectId,
    totalTargets: targets.length,
    createdCount,
    updatedCount,
    unchangedCount,
    skippedProtected
  };
}

if (require.main === module) {
  initializeDatabase()
    .then((summary) => {
      process.exit(summary.skippedProtected > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error('\n[ERROR] Failed to initialize Firestore database:');
      console.error(' ', err.message);
      console.error('\nTroubleshooting:');
      console.error('  1. Verify FIREBASE_PROJECT_ID in backend/.env');
      console.error('  2. Run `gcloud auth application-default login` (or start Firestore Emulator)');
      process.exit(1);
    });
}

module.exports = { initializeDatabase };
