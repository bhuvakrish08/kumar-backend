/**
 * Unified Firebase Admin SDK Configuration (backend/config/firebase.js)
 *
 * - Single authoritative Firebase initialization for Express runtime, Firestore/Storage services, and CLI scripts
 * - Modular firebase-admin v14 compatible (`firebase-admin/app`, `/firestore`, `/storage`) with compat `admin` export
 * - Singleton initialization (prevents duplicate Firebase Admin app instances)
 * - Uses Application Default Credentials (ADC) automatically on Google Cloud Run
 * - Supports explicit GOOGLE_APPLICATION_CREDENTIALS, FIREBASE_SERVICE_ACCOUNT_JSON, and Firebase Emulator Suite
 * - Never exposes or hardcodes private keys
 */

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { initializeApp, getApps, getApp, applicationDefault, cert } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');
const { getAuth } = require('firebase-admin/auth');

let initializedApp = null;
let firestoreInstance = null;
let initError = null;

function firestoreCompat(appInstance) {
  return getFirestore(appInstance || getFirebaseApp());
}
firestoreCompat.FieldValue = FieldValue;
firestoreCompat.Timestamp = Timestamp;

function storageCompat(appInstance) {
  return getStorage(appInstance || getFirebaseApp());
}

function authCompat(appInstance) {
  return getAuth(appInstance || getFirebaseApp());
}

const admin = {
  get apps() {
    return getApps();
  },
  app: (name) => getApp(name),
  initializeApp,
  credential: {
    applicationDefault,
    cert
  },
  firestore: firestoreCompat,
  storage: storageCompat,
  auth: authCompat
};

function resolveCredentialsEnvPath() {
  const rawCred = (process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  if (!rawCred) return '';

  const resolvedDirect = path.resolve(rawCred);
  if (fs.existsSync(resolvedDirect) && fs.statSync(resolvedDirect).isFile()) {
    return resolvedDirect;
  }

  // Resolve paths like ./config/serviceAccountKey.json relative to backend/ when invoked from repo root
  const backendRelative = path.resolve(__dirname, '..', rawCred);
  if (fs.existsSync(backendRelative) && fs.statSync(backendRelative).isFile()) {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = backendRelative;
    return backendRelative;
  }

  return '';
}

function isEmulatorMode() {
  return Boolean(
    process.env.FIREBASE_AUTH_EMULATOR_HOST ||
    process.env.FIRESTORE_EMULATOR_HOST ||
    process.env.FIREBASE_STORAGE_EMULATOR_HOST
  );
}

function isEmulatorConfigured() {
  return isEmulatorMode();
}

function getProjectId() {
  return (
    process.env.FIREBASE_PROJECT_ID ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GCLOUD_PROJECT ||
    (isEmulatorMode() ? 'demo-dossier-contacts' : '')
  ).trim();
}

function getDefaultStorageBucket(projectId) {
  if (process.env.FIREBASE_STORAGE_BUCKET && process.env.FIREBASE_STORAGE_BUCKET.trim()) {
    return process.env.FIREBASE_STORAGE_BUCKET.trim();
  }
  return projectId ? `${projectId}.firebasestorage.app` : '';
}

function isFirebaseConfigured() {
  if (isEmulatorMode()) return true;
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON && process.env.FIREBASE_SERVICE_ACCOUNT_JSON.trim()) {
    try {
      const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      if (parsed && typeof parsed === 'object' && parsed.project_id) return true;
    } catch {
      return false;
    }
  }
  if (resolveCredentialsEnvPath()) return true;
  if (process.env.K_SERVICE || process.env.CLOUD_RUN_JOB || process.env.GOOGLE_CLOUD_PROJECT) {
    return true;
  }
  return false;
}

function buildCredential() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      return cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON));
    } catch (err) {
      throw new Error(`Invalid FIREBASE_SERVICE_ACCOUNT_JSON format: ${err.message}`);
    }
  }
  const rawCred = (process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  const resolved = resolveCredentialsEnvPath();
  if (rawCred && !resolved) {
    throw new Error('GOOGLE_APPLICATION_CREDENTIALS is set but the referenced service account file does not exist.');
  }
  return applicationDefault();
}

function getFirebaseApp() {
  if (initializedApp) return initializedApp;
  const existingApps = getApps();
  if (existingApps.length > 0) {
    initializedApp = getApp();
    return initializedApp;
  }

  try {
    const projectId = getProjectId() || undefined;
    const storageBucket = getDefaultStorageBucket(projectId) || undefined;

    const options = {};
    if (projectId) options.projectId = projectId;
    if (storageBucket) options.storageBucket = storageBucket;

    if (isEmulatorMode() && !resolveCredentialsEnvPath() && !process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      if (!options.projectId) options.projectId = 'demo-dossier-contacts';
      if (!options.storageBucket) options.storageBucket = `${options.projectId}.firebasestorage.app`;
    } else {
      options.credential = buildCredential();
    }

    initializedApp = initializeApp(options);
    initError = null;
    return initializedApp;
  } catch (err) {
    initError = err;
    console.error('[Firebase] Initialization error:', err.message);
    throw err;
  }
}

function getDb() {
  if (firestoreInstance) {
    return firestoreInstance;
  }

  const app = getFirebaseApp();
  const db = getFirestore(app);
  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // Safe to ignore if already configured
  }
  firestoreInstance = db;
  return firestoreInstance;
}

function getStorageBucket() {
  const app = getFirebaseApp();
  const bucketName = getDefaultStorageBucket(getProjectId() || app.options.projectId) || app.options.storageBucket || undefined;
  return bucketName ? getStorage(app).bucket(bucketName) : getStorage(app).bucket();
}

function getFirebaseAuth() {
  return getAuth(getFirebaseApp());
}

/**
 * CLI-friendly initializer helper (used by initializeDatabase.js, checkDatabase.js, resetDatabase.js)
 */
function initFirebase() {
  const projectId = getProjectId();
  if (!projectId) {
    throw new Error(
      'FIREBASE_PROJECT_ID is missing. Set FIREBASE_PROJECT_ID in backend/.env ' +
      '(or set FIRESTORE_EMULATOR_HOST for local emulator testing).'
    );
  }

  const app = getFirebaseApp();
  const db = getDb();
  const bucket = getStorageBucket();
  return { admin, app, db, bucket, projectId, FieldValue, Timestamp };
}

function getFirebaseStatus() {
  const projectId = getProjectId();
  const storageBucket = getDefaultStorageBucket(projectId);
  return {
    configured: isFirebaseConfigured(),
    initialized: Boolean(initializedApp || getApps().length > 0),
    emulatorMode: isEmulatorMode(),
    projectId: projectId || null,
    storageBucket: storageBucket || null,
    error: initError ? initError.message : null
  };
}

module.exports = {
  admin,
  FieldValue,
  Timestamp,
  getFirebaseApp,
  getDb,
  getStorageBucket,
  getFirebaseAuth,
  initFirebase,
  getProjectId,
  isEmulatorMode,
  isEmulatorConfigured,
  isFirebaseConfigured,
  getFirebaseStatus
};
