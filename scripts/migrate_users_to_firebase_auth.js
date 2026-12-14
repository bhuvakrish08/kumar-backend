/**
 * Safe Idempotent Migration Script: Existing Firestore Users -> Firebase Authentication
 *
 * - Default mode is `--dry-run` (read-only analysis; zero mutations)
 * - Pass `--execute` to import/create Firebase Auth users (`BCRYPT` hash import)
 *   and link `firebase_uid` on Firestore `users` documents.
 * - Atomicity note: Firebase Auth creation/import and Firestore `linkUserFirebaseUid`
 *   span two separate services and are NOT one distributed atomic transaction.
 *   `linkUserFirebaseUid` uses a single-document Firestore conditional transaction;
 *   if Auth creation succeeds and Firestore linking fails, the orphan is reported
 *   separately and recovers cleanly on retry (or rolls back the newly created Auth
 *   user only when `--cleanup-new-orphans` is explicitly specified).
 * - Never deletes pre-existing Firebase Auth users, never overwrites existing
 *   Auth users with mismatched identities, and never auto-reactivates disabled Auth users.
 * - Never modifies existing Firestore roles, permissions, IDs (`id`), or statuses.
 * - Never exposes passwords, password hashes, or unredacted PII in logs/reports.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('dotenv').config();

const { getDb, getFirebaseAuth } = require('../config/firebase');
const { isSchemaSampleDoc, linkUserFirebaseUid } = require('../src/services/firestore/firestoreService');

function isValidBcryptHash(val) {
  return typeof val === 'string' && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(val.trim());
}

function selectValidBcryptHash(userDoc) {
  const candidates = [userDoc?.password_hash, userDoc?.password]
    .map((h) => (typeof h === 'string' ? h.trim() : ''));
  return candidates.find(isValidBcryptHash) || '';
}

function redactEmail(email) {
  const s = String(email || '').trim();
  const at = s.indexOf('@');
  if (at <= 1) return s ? '***' : '';
  return `${s[0]}***${s.slice(at)}`;
}

function sanitizeErrorMessage(errMessage, rawEmail = '') {
  let msg = String(errMessage || 'Unknown error');
  if (rawEmail) {
    const cleanEmail = String(rawEmail).trim();
    if (cleanEmail) {
      const escaped = cleanEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      msg = msg.replace(new RegExp(escaped, 'gi'), redactEmail(cleanEmail));
    }
  }
  msg = msg.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (match) => redactEmail(match));
  msg = msg.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
  msg = msg.replace(/\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g, '[REDACTED_HASH]');
  return msg;
}

function getAppUserId(userDoc) {
  if (userDoc?.id !== undefined && userDoc?.id !== null && String(userDoc.id).trim() !== '') {
    return userDoc.id;
  }
  return userDoc?._docId;
}

function deterministicUidForUser(userDoc) {
  if (userDoc?.firebase_uid && String(userDoc.firebase_uid).trim()) {
    return String(userDoc.firebase_uid).trim();
  }
  const appId = String(getAppUserId(userDoc)).trim();
  return `dossier_user_${appId}`;
}

function isSyntheticTestUser(userDoc) {
  if (userDoc?.is_synthetic_test === true) return true;
  const uname = String(userDoc?.username || '').trim().toLowerCase();
  const email = String(userDoc?.email_lower || userDoc?.email || '').trim().toLowerCase();
  const fbUid = String(userDoc?.firebase_uid || '').trim();
  return (
    uname.startsWith('test_suite_user_') ||
    fbUid.startsWith('ts_firebase_uid_') ||
    (uname.startsWith('reguser_') && email.endsWith('@example.com'))
  );
}

function isFirestoreUserDisabled(userDoc) {
  return (
    userDoc?.isActive === false ||
    ['disabled', 'inactive', 'suspended'].includes(String(userDoc?.status || '').trim().toLowerCase())
  );
}

function buildDuplicateConflictPreScan(realDocs) {
  const emailToDocIds = new Map();
  const storedUidToDocIds = new Map();
  const plannedUidToDocIds = new Map();

  for (const userDoc of realDocs) {
    const email = String(userDoc.email_lower || userDoc.email || '').trim().toLowerCase();
    if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const list = emailToDocIds.get(email) || [];
      list.push(userDoc._docId);
      emailToDocIds.set(email, list);
    }

    const storedUid = userDoc.firebase_uid ? String(userDoc.firebase_uid).trim() : '';
    if (storedUid) {
      const uidList = storedUidToDocIds.get(storedUid) || [];
      uidList.push(userDoc._docId);
      storedUidToDocIds.set(storedUid, uidList);
    }

    const plannedUid = deterministicUidForUser(userDoc);
    const plannedList = plannedUidToDocIds.get(plannedUid) || [];
    plannedList.push(userDoc._docId);
    plannedUidToDocIds.set(plannedUid, plannedList);
  }

  return { emailToDocIds, storedUidToDocIds, plannedUidToDocIds };
}

async function lookupAuthUserByUidSafe(auth, uid) {
  if (!uid) return null;
  try {
    return await auth.getUser(uid);
  } catch (err) {
    if (err?.code === 'auth/user-not-found') return null;
    throw err;
  }
}

async function lookupAuthUserByEmailSafe(auth, email) {
  if (!email) return null;
  try {
    return await auth.getUserByEmail(email);
  } catch (err) {
    if (err?.code === 'auth/user-not-found') return null;
    throw err;
  }
}

function detectAuthLookupConflicts({ email, storedUid, targetUid, byStoredUid, byEmail, byTargetUid }) {
  if (byStoredUid && byEmail && byStoredUid.uid !== byEmail.uid) {
    return {
      status: 'CONFLICT_FIREBASE_UID_AND_EMAIL_DIFFERENT_AUTH_USERS',
      details: { storedUid, authUidByEmail: byEmail.uid }
    };
  }
  if (byStoredUid && String(byStoredUid.email || '').trim().toLowerCase() !== email) {
    return {
      status: 'CONFLICT_STORED_UID_EMAIL_DRIFT',
      details: { storedUid, authEmailRedacted: redactEmail(byStoredUid.email || '') }
    };
  }
  if (!storedUid && byTargetUid && String(byTargetUid.email || '').trim().toLowerCase() !== email) {
    return {
      status: 'CONFLICT_UID_COLLISION',
      details: { conflictingUid: targetUid, authEmailRedacted: redactEmail(byTargetUid.email || '') }
    };
  }
  if (byEmail && storedUid && storedUid !== byEmail.uid) {
    return {
      status: 'CONFLICT_FIREBASE_UID_MISMATCH',
      details: { firestoreUid: storedUid, authUid: byEmail.uid }
    };
  }
  if (byTargetUid && byEmail && byTargetUid.uid !== byEmail.uid) {
    return {
      status: 'CONFLICT_PLANNED_UID_AND_EMAIL_CONFLICT',
      details: { plannedUid: targetUid, authUidByEmail: byEmail.uid }
    };
  }
  return null;
}

async function analyzeAndMigrateUsers({
  execute = false,
  includeSynthetic = false,
  cleanupNewAuthOnLinkFailure = false,
  db: injectedDb = null,
  auth: injectedAuth = null,
  linkFn = linkUserFirebaseUid
} = {}) {
  const db = injectedDb || getDb();
  const auth = injectedAuth || getFirebaseAuth();

  const snap = await db.collection('users').get();
  const allNonSchemaDocs = snap.docs
    .filter((d) => !isSchemaSampleDoc(d))
    .map((d) => ({ _docId: d.id, ...d.data() }));
  const skippedSyntheticCount = includeSynthetic ? 0 : allNonSchemaDocs.filter(isSyntheticTestUser).length;
  const realDocs = includeSynthetic ? allNonSchemaDocs : allNonSchemaDocs.filter((u) => !isSyntheticTestUser(u));

  const { emailToDocIds, storedUidToDocIds, plannedUidToDocIds } = buildDuplicateConflictPreScan(realDocs);

  const report = {
    mode: execute ? 'EXECUTE' : 'DRY_RUN',
    discoveredCount: realDocs.length,
    skippedSyntheticCount,
    alreadyMappedCount: 0,
    recoveredOrphanCount: 0,
    readyForBcryptImportCount: 0,
    requiresPasswordResetCount: 0,
    successfullyMappedCount: 0,
    duplicateOrConflictingCount: 0,
    missingEmailCount: 0,
    disabledAccountCount: 0,
    disabledMismatchCount: 0,
    manualApprovalRequiredCount: 0,
    orphanedCount: 0,
    failureCount: 0,
    orphanedUsers: [],
    cleanupOutcomes: [],
    entries: []
  };

  for (const userDoc of realDocs) {
    const appUserId = getAppUserId(userDoc);
    const email = String(userDoc.email_lower || userDoc.email || '').trim().toLowerCase();
    const isDisabled = isFirestoreUserDisabled(userDoc);
    const storedUid = userDoc.firebase_uid ? String(userDoc.firebase_uid).trim() : '';
    const targetUid = deterministicUidForUser(userDoc);

    if (isDisabled) report.disabledAccountCount++;

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      report.missingEmailCount++;
      report.entries.push({
        appUserId,
        emailRedacted: redactEmail(email),
        status: 'SKIPPED_MISSING_OR_INVALID_EMAIL',
        role: userDoc.role || 'owner',
        disabled: isDisabled
      });
      continue;
    }

    const dupEmailDocs = emailToDocIds.get(email) || [];
    if (dupEmailDocs.length > 1) {
      report.duplicateOrConflictingCount++;
      report.entries.push({
        appUserId,
        emailRedacted: redactEmail(email),
        status: 'CONFLICT_DUPLICATE_EMAIL_IN_FIRESTORE',
        conflictingDocIds: dupEmailDocs.filter((id) => id !== userDoc._docId)
      });
      continue;
    }

    const dupStoredUidDocs = storedUid ? (storedUidToDocIds.get(storedUid) || []) : [];
    const dupPlannedUidDocs = plannedUidToDocIds.get(targetUid) || [];
    if (dupStoredUidDocs.length > 1 || dupPlannedUidDocs.length > 1) {
      report.duplicateOrConflictingCount++;
      report.entries.push({
        appUserId,
        emailRedacted: redactEmail(email),
        status: 'CONFLICT_DUPLICATE_FIREBASE_UID_IN_FIRESTORE',
        uid: storedUid || targetUid,
        conflictingDocIds: (dupStoredUidDocs.length > 1 ? dupStoredUidDocs : dupPlannedUidDocs).filter((id) => id !== userDoc._docId)
      });
      continue;
    }

    let byStoredUid = null;
    let byEmail = null;
    let byTargetUid = null;
    try {
      byStoredUid = storedUid ? await lookupAuthUserByUidSafe(auth, storedUid) : null;
      byEmail = await lookupAuthUserByEmailSafe(auth, email);
      byTargetUid = targetUid !== storedUid ? await lookupAuthUserByUidSafe(auth, targetUid) : byStoredUid;
    } catch (err) {
      report.failureCount++;
      report.entries.push({
        appUserId,
        emailRedacted: redactEmail(email),
        status: 'AUTH_LOOKUP_FAILED',
        error: sanitizeErrorMessage(err.message, email)
      });
      continue;
    }

    const authConflict = detectAuthLookupConflicts({
      email,
      storedUid,
      targetUid,
      byStoredUid,
      byEmail,
      byTargetUid
    });
    if (authConflict) {
      report.duplicateOrConflictingCount++;
      report.entries.push({
        appUserId,
        emailRedacted: redactEmail(email),
        status: authConflict.status,
        ...authConflict.details
      });
      continue;
    }

    const existingAuthUser = byStoredUid || byEmail || byTargetUid;

    if (existingAuthUser) {
      const existingAuthDisabled = Boolean(existingAuthUser.disabled);
      const disabledMismatch = existingAuthDisabled !== isDisabled;
      let authDisabledAction = 'NONE';
      let manualApprovalRequired = false;

      if (disabledMismatch) {
        report.disabledMismatchCount++;
        if (isDisabled && !existingAuthDisabled) {
          if (execute) {
            try {
              await auth.updateUser(existingAuthUser.uid, { disabled: true });
              authDisabledAction = 'DISABLED_IN_AUTH';
            } catch (disableErr) {
              report.failureCount++;
              report.entries.push({
                appUserId,
                emailRedacted: redactEmail(email),
                status: 'AUTH_DISABLE_SYNC_FAILED',
                firebaseUid: existingAuthUser.uid,
                error: sanitizeErrorMessage(disableErr.message, email)
              });
              continue;
            }
          } else {
            authDisabledAction = 'DRY_RUN_WOULD_DISABLE_IN_AUTH';
          }
        } else if (!isDisabled && existingAuthDisabled) {
          // Safety guardrail: Never auto-reactivate disabled Firebase Auth accounts
          manualApprovalRequired = true;
          report.manualApprovalRequiredCount++;
          authDisabledAction = 'DISABLED_IN_AUTH_MANUAL_APPROVAL_REQUIRED';
        }
      }

      if (storedUid === existingAuthUser.uid) {
        report.alreadyMappedCount++;
        report.entries.push({
          appUserId,
          emailRedacted: redactEmail(email),
          status: manualApprovalRequired ? 'ALREADY_MAPPED_DISABLED_IN_AUTH_MANUAL_APPROVAL_REQUIRED' : 'ALREADY_MAPPED',
          firebaseUid: existingAuthUser.uid,
          role: userDoc.role || 'owner',
          disabled: isDisabled,
          authDisabled: existingAuthDisabled,
          disabledMismatch,
          authDisabledAction,
          manualApprovalRequired
        });
        continue;
      }

      // Partial migration recovery: existing Auth account not yet linked in Firestore
      if (execute) {
        try {
          await linkFn(userDoc._docId, existingAuthUser.uid);
          report.successfullyMappedCount++;
          report.recoveredOrphanCount++;
          report.entries.push({
            appUserId,
            emailRedacted: redactEmail(email),
            status: 'RECOVERED_PARTIAL_MIGRATION_LINKED',
            firebaseUid: existingAuthUser.uid,
            role: userDoc.role || 'owner',
            disabled: isDisabled,
            authDisabled: isDisabled ? true : existingAuthDisabled,
            disabledMismatch,
            authDisabledAction,
            manualApprovalRequired
          });
        } catch (err) {
          report.failureCount++;
          report.entries.push({
            appUserId,
            emailRedacted: redactEmail(email),
            status: 'LINK_FAILED',
            firebaseUid: existingAuthUser.uid,
            error: sanitizeErrorMessage(err.message, email)
          });
        }
      } else {
        report.entries.push({
          appUserId,
          emailRedacted: redactEmail(email),
          status: 'DRY_RUN_WOULD_LINK_EXISTING_AUTH_USER',
          firebaseUid: existingAuthUser.uid,
          role: userDoc.role || 'owner',
          disabled: isDisabled,
          authDisabled: existingAuthDisabled,
          disabledMismatch,
          authDisabledAction,
          manualApprovalRequired
        });
      }
      continue;
    }

    // No Firebase Auth user yet for this identity
    const rawHash = selectValidBcryptHash(userDoc);
    const hasBcrypt = Boolean(rawHash);
    if (hasBcrypt) {
      report.readyForBcryptImportCount++;
    } else {
      report.requiresPasswordResetCount++;
    }

    if (!execute) {
      report.entries.push({
        appUserId,
        emailRedacted: redactEmail(email),
        status: hasBcrypt ? 'DRY_RUN_READY_BCRYPT_IMPORT' : 'DRY_RUN_CREATE_WITHOUT_PASSWORD_RESET_REQUIRED',
        plannedUid: targetUid,
        role: userDoc.role || 'owner',
        disabled: isDisabled,
        requiresPasswordReset: !hasBcrypt
      });
      continue;
    }

    let createdNewAuthUser = false;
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
      createdNewAuthUser = true;
    } catch (authErr) {
      report.failureCount++;
      report.entries.push({
        appUserId,
        emailRedacted: redactEmail(email),
        status: 'AUTH_CREATE_OR_IMPORT_FAILED',
        error: sanitizeErrorMessage(authErr.message, email)
      });
      continue;
    }

    try {
      await linkFn(userDoc._docId, targetUid);
      report.successfullyMappedCount++;
      report.entries.push({
        appUserId,
        emailRedacted: redactEmail(email),
        status: hasBcrypt ? 'MIGRATED_WITH_BCRYPT_HASH' : 'MIGRATED_PASSWORD_RESET_REQUIRED',
        firebaseUid: targetUid,
        role: userDoc.role || 'owner',
        disabled: isDisabled,
        requiresPasswordReset: !hasBcrypt
      });
    } catch (linkErr) {
      const sanitizedLinkErr = sanitizeErrorMessage(linkErr.message, email);
      report.failureCount++;

      let finalStatus = 'ORPHANED_AUTH_CREATED_LINK_FAILED';
      const cleanupRecord = {
        appUserId,
        firebaseUid: targetUid,
        emailRedacted: redactEmail(email),
        cleanupAttempted: false,
        outcome: 'PRESERVED_FOR_RETRY_OR_MANUAL_REVIEW'
      };

      if (cleanupNewAuthOnLinkFailure && createdNewAuthUser) {
        cleanupRecord.cleanupAttempted = true;
        try {
          await auth.deleteUser(targetUid);
          cleanupRecord.outcome = 'CLEANED_UP_NEW_AUTH';
          finalStatus = 'MIGRATION_ROLLED_BACK_LINK_FAILED';
        } catch (cleanupErr) {
          cleanupRecord.outcome = 'CLEANUP_FAILED_ORPHAN_REMAINS';
          cleanupRecord.cleanupError = sanitizeErrorMessage(cleanupErr.message, email);
        }
      }

      report.cleanupOutcomes.push(cleanupRecord);
      if (cleanupRecord.outcome !== 'CLEANED_UP_NEW_AUTH') {
        report.orphanedCount++;
        report.orphanedUsers.push({
          appUserId,
          firebaseUid: targetUid,
          emailRedacted: redactEmail(email),
          reason: sanitizedLinkErr
        });
      }

      report.entries.push({
        appUserId,
        emailRedacted: redactEmail(email),
        status: finalStatus,
        firebaseUid: targetUid,
        error: sanitizedLinkErr,
        cleanupOutcome: cleanupRecord.outcome
      });
    }
  }

  return report;
}

if (require.main === module) {
  const execute = process.argv.includes('--execute');
  const includeSynthetic = process.argv.includes('--include-synthetic');
  const cleanupNewAuthOnLinkFailure = process.argv.includes('--cleanup-new-orphans');

  analyzeAndMigrateUsers({ execute, includeSynthetic, cleanupNewAuthOnLinkFailure })
    .then((report) => {
      console.log('=== Firebase Auth User Migration Report ===');
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.failureCount > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error('❌ Migration error:', sanitizeErrorMessage(err.message));
      process.exit(1);
    });
}

module.exports = {
  analyzeAndMigrateUsers,
  detectAuthLookupConflicts,
  isValidBcryptHash,
  selectValidBcryptHash,
  deterministicUidForUser,
  sanitizeErrorMessage,
  redactEmail,
  isSyntheticTestUser,
  isFirestoreUserDisabled,
  buildDuplicateConflictPreScan
};
