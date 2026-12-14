/**
 * Safe Idempotent Migration Script: Existing Firestore Users -> Firebase Authentication
 *
 * - Default mode is `--dry-run` (read-only analysis; zero mutations)
 * - Pass `--execute` to import users into Firebase Auth (`BCRYPT` hash import)
 *   and atomically record `firebase_uid` on Firestore `users` documents.
 * - Never overwrites existing roles, application IDs (`id`), or active states.
 * - Never exposes passwords or full PII in console output.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('dotenv').config();

const { getDb, getFirebaseAuth } = require('../config/firebase');
const { isSchemaSampleDoc, linkUserFirebaseUid } = require('../src/services/firestore/firestoreService');

function isValidBcryptHash(val) {
  return typeof val === 'string' && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(val.trim());
}

function redactEmail(email) {
  const s = String(email || '').trim();
  const at = s.indexOf('@');
  if (at <= 1) return s ? '***' : '';
  return `${s[0]}***${s.slice(at)}`;
}

function deterministicUidForUser(userDoc) {
  if (userDoc.firebase_uid && String(userDoc.firebase_uid).trim()) {
    return String(userDoc.firebase_uid).trim();
  }
  const appId = userDoc.id !== undefined && userDoc.id !== null ? String(userDoc.id).trim() : String(userDoc._docId);
  return `dossier_user_${appId}`;
}

async function analyzeAndMigrateUsers({ execute = false } = {}) {
  const db = getDb();
  const auth = getFirebaseAuth();

  const snap = await db.collection('users').get();
  const realDocs = snap.docs
    .filter((d) => !isSchemaSampleDoc(d))
    .map((d) => ({ _docId: d.id, ...d.data() }));

  const report = {
    mode: execute ? 'EXECUTE' : 'DRY_RUN',
    discoveredCount: realDocs.length,
    alreadyMappedCount: 0,
    readyForBcryptImportCount: 0,
    requiresPasswordResetCount: 0,
    successfullyMappedCount: 0,
    duplicateOrConflictingCount: 0,
    missingEmailCount: 0,
    disabledAccountCount: 0,
    failureCount: 0,
    entries: []
  };

  const seenEmails = new Map();

  for (const userDoc of realDocs) {
    const email = String(userDoc.email_lower || userDoc.email || '').trim().toLowerCase();
    const isDisabled = userDoc.isActive === false || ['disabled', 'inactive', 'suspended'].includes(String(userDoc.status || '').toLowerCase());
    if (isDisabled) report.disabledAccountCount++;

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      report.missingEmailCount++;
      report.entries.push({
        appUserId: userDoc.id || userDoc._docId,
        emailRedacted: redactEmail(email),
        status: 'SKIPPED_MISSING_OR_INVALID_EMAIL',
        role: userDoc.role || 'owner',
        disabled: isDisabled
      });
      continue;
    }

    if (seenEmails.has(email)) {
      report.duplicateOrConflictingCount++;
      report.entries.push({
        appUserId: userDoc.id || userDoc._docId,
        emailRedacted: redactEmail(email),
        status: 'CONFLICT_DUPLICATE_EMAIL_IN_FIRESTORE',
        conflictingWithAppUserId: seenEmails.get(email)
      });
      continue;
    }
    seenEmails.set(email, userDoc.id || userDoc._docId);

    const rawHash = (userDoc.password_hash || userDoc.password || '').trim();
    const hasBcrypt = isValidBcryptHash(rawHash);
    if (!hasBcrypt) {
      report.requiresPasswordResetCount++;
    } else {
      report.readyForBcryptImportCount++;
    }

    let existingAuthUser = null;
    try {
      existingAuthUser = await auth.getUserByEmail(email);
    } catch (err) {
      if (err?.code !== 'auth/user-not-found') {
        report.failureCount++;
        report.entries.push({
          appUserId: userDoc.id || userDoc._docId,
          emailRedacted: redactEmail(email),
          status: 'AUTH_LOOKUP_FAILED',
          error: err.message
        });
        continue;
      }
    }

    if (existingAuthUser) {
      if (userDoc.firebase_uid && userDoc.firebase_uid !== existingAuthUser.uid) {
        report.duplicateOrConflictingCount++;
        report.entries.push({
          appUserId: userDoc.id || userDoc._docId,
          emailRedacted: redactEmail(email),
          status: 'CONFLICT_FIREBASE_UID_MISMATCH',
          firestoreUid: userDoc.firebase_uid,
          authUid: existingAuthUser.uid
        });
        continue;
      }

      if (userDoc.firebase_uid === existingAuthUser.uid) {
        report.alreadyMappedCount++;
        report.entries.push({
          appUserId: userDoc.id || userDoc._docId,
          emailRedacted: redactEmail(email),
          status: 'ALREADY_MAPPED',
          firebaseUid: existingAuthUser.uid,
          role: userDoc.role || 'owner',
          disabled: isDisabled
        });
        continue;
      }

      if (execute) {
        try {
          await linkUserFirebaseUid(userDoc._docId, existingAuthUser.uid);
          report.successfullyMappedCount++;
          report.entries.push({
            appUserId: userDoc.id || userDoc._docId,
            emailRedacted: redactEmail(email),
            status: 'LINKED_EXISTING_AUTH_USER',
            firebaseUid: existingAuthUser.uid,
            role: userDoc.role || 'owner'
          });
        } catch (err) {
          report.failureCount++;
          report.entries.push({
            appUserId: userDoc.id || userDoc._docId,
            emailRedacted: redactEmail(email),
            status: 'LINK_FAILED',
            error: err.message
          });
        }
      } else {
        report.entries.push({
          appUserId: userDoc.id || userDoc._docId,
          emailRedacted: redactEmail(email),
          status: 'DRY_RUN_WOULD_LINK_EXISTING_AUTH_USER',
          firebaseUid: existingAuthUser.uid,
          role: userDoc.role || 'owner',
          disabled: isDisabled
        });
      }
      continue;
    }

    // No Firebase Auth user yet
    const targetUid = deterministicUidForUser(userDoc);
    if (!execute) {
      report.entries.push({
        appUserId: userDoc.id || userDoc._docId,
        emailRedacted: redactEmail(email),
        status: hasBcrypt ? 'DRY_RUN_READY_BCRYPT_IMPORT' : 'DRY_RUN_CREATE_WITHOUT_PASSWORD_RESET_REQUIRED',
        plannedUid: targetUid,
        role: userDoc.role || 'owner',
        disabled: isDisabled,
        requiresPasswordReset: !hasBcrypt
      });
      continue;
    }

    try {
      const displayName = userDoc.full_name || userDoc.name || userDoc.username || undefined;
      if (hasBcrypt) {
        const importRes = await auth.importUsers(
          [
            {
              uid: targetUid,
              email,
              emailVerified: false,
              displayName,
              disabled: isDisabled,
              passwordHash: Buffer.from(rawHash, 'utf8')
            }
          ],
          { hash: { algorithm: 'BCRYPT' } }
        );
        if (importRes.failureCount > 0) {
          const firstErr = importRes.errors[0]?.error;
          throw new Error(firstErr ? `${firstErr.code || ''} ${firstErr.message}` : 'Firebase importUsers failed');
        }
      } else {
        await auth.createUser({
          uid: targetUid,
          email,
          displayName,
          disabled: isDisabled
        });
      }

      await linkUserFirebaseUid(userDoc._docId, targetUid);
      report.successfullyMappedCount++;
      report.entries.push({
        appUserId: userDoc.id || userDoc._docId,
        emailRedacted: redactEmail(email),
        status: hasBcrypt ? 'MIGRATED_WITH_BCRYPT_HASH' : 'MIGRATED_PASSWORD_RESET_REQUIRED',
        firebaseUid: targetUid,
        role: userDoc.role || 'owner',
        disabled: isDisabled,
        requiresPasswordReset: !hasBcrypt
      });
    } catch (err) {
      report.failureCount++;
      report.entries.push({
        appUserId: userDoc.id || userDoc._docId,
        emailRedacted: redactEmail(email),
        status: 'MIGRATION_FAILED',
        error: err.message
      });
    }
  }

  return report;
}

if (require.main === module) {
  const execute = process.argv.includes('--execute');
  analyzeAndMigrateUsers({ execute })
    .then((report) => {
      console.log('=== Firebase Auth User Migration Report ===');
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.failureCount > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error('❌ Migration error:', err.message);
      process.exit(1);
    });
}

module.exports = { analyzeAndMigrateUsers, isValidBcryptHash, deterministicUidForUser };
