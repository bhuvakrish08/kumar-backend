/**
 * Safe Sample Schema Reset Script (`npm run reset-db`)
 *
 * Safety Guardrails:
 * 1. Inspects ONLY expected `_schema` sample document paths.
 * 2. Verifies `_isSchemaSample === true` AND `_schemaSystem === 'dossier-firebase-init'` before queuing deletion.
 * 3. Displays the exact list of sample documents to be deleted.
 * 4. Requires explicit confirmation (type `DELETE` or pass `--confirm`).
 * 5. Never deletes arbitrary production documents or entire collections blindly.
 */

const readline = require('readline');
const { initFirebase, getProjectId } = require('../config/firebase');
const { listExpectedDocumentTargets } = require('../schemas');

const AUTO_CONFIRM = process.argv.includes('--confirm');

function askConfirmation(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function resetDatabase() {
  console.log('============================================================');
  console.log('  Dossier Firestore Sample Schema Reset (`reset-db`)');
  console.log('============================================================');

  try {
    const { db } = initFirebase();
    console.log(`Target Project: ${getProjectId()}\n`);

    // Reverse order deletes subcollection `_schema` docs before parent `contacts/_schema`
    const targets = listExpectedDocumentTargets(db).reverse();
    const candidatesToDelete = [];

    for (const target of targets) {
      const snap = await target.ref.get();
      if (!snap.exists) continue;

      const data = snap.data() || {};
      if (
        snap.id === '_schema' &&
        data._isSchemaSample === true &&
        data._schemaSystem === 'dossier-firebase-init'
      ) {
        if (target.path === 'contacts/_schema') {
          const subNames = ['interactions', 'relationships', 'history'];
          let hasNonSampleSubdoc = false;
          for (const subName of subNames) {
            const subSnap = await target.ref.collection(subName).limit(2).get();
            const unexpected = subSnap.docs.find((doc) => doc.id !== '_schema');
            if (unexpected) {
              console.log(`  [SKIPPED] ${target.path} (found non-sample document ${subName}/${unexpected.id})`);
              hasNonSampleSubdoc = true;
              break;
            }
          }
          if (hasNonSampleSubdoc) continue;
        }
        candidatesToDelete.push(target);
      } else {
        console.log(`  [SKIPPED] ${target.path} (not tagged as initialization sample document)`);
      }
    }

    if (candidatesToDelete.length === 0) {
      console.log('No sample `_schema` documents found to delete. Production data is untouched.');
      process.exit(0);
    }

    console.log('The following sample schema documents will be permanently deleted:');
    for (const item of candidatesToDelete) {
      console.log(`  - ${item.path}`);
    }
    console.log('');

    if (!AUTO_CONFIRM) {
      const answer = await askConfirmation('Type DELETE to confirm deleting ONLY the sample documents above: ');
      if (answer !== 'DELETE') {
        console.log('Reset cancelled by user. Nothing was deleted.');
        process.exit(0);
      }
    }

    let deletedCount = 0;
    for (const item of candidatesToDelete) {
      await item.ref.delete();
      deletedCount++;
      console.log(`  [DELETED] ${item.path}`);
    }

    console.log('\n============================================================');
    console.log(`Reset complete: Deleted ${deletedCount} sample schema document(s).`);
    console.log('All non-sample / application records remain completely untouched.');
    console.log('============================================================');
    process.exit(0);
  } catch (err) {
    console.error('\n[ERROR] Reset failed:', err.message);
    process.exit(1);
  }
}

resetDatabase();
