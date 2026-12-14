/**
 * Database Engine Selector & Cached Health Check Helper
 *
 * Selects 'firestore' (target Firebase/Cloud Run database) or 'mysql' (legacy/rollback DB).
 * Priority:
 *   1. Explicit DB_ENGINE env var ('firestore' | 'mysql')
 *   2. 'firestore' automatically when Firebase Admin / Emulator / Cloud Run ADC is configured
 *   3. 'mysql' fallback when running locally without Firebase credentials
 */

const { isFirebaseConfigured, getDb } = require('../../config/firebase');

let warnedInvalidEngine = false;
const HEALTH_CACHE_TTL_MS = 3000;
let lastHealthCache = { expiresAt: 0, engine: null, result: null };

function getDbEngine() {
  const explicit = (process.env.DB_ENGINE || '').trim().toLowerCase();
  if (explicit === 'firestore') return 'firestore';
  if (explicit === 'mysql') return 'mysql';
  if (explicit && !warnedInvalidEngine) {
    warnedInvalidEngine = true;
    console.warn('[dbEngine] Unrecognized DB_ENGINE setting; falling back to credential auto-detection.');
  }
  if (isFirebaseConfigured()) return 'firestore';
  return 'mysql';
}

function isFirestoreActive() {
  return getDbEngine() === 'firestore';
}

async function checkActiveDbHealth() {
  const engine = getDbEngine();
  const now = Date.now();
  if (lastHealthCache.result && lastHealthCache.engine === engine && lastHealthCache.expiresAt > now) {
    return lastHealthCache.result;
  }

  let result;
  if (engine === 'firestore') {
    try {
      const db = getDb();
      await db.collection('system').doc('health_probe').get();
      result = { connected: true, engine: 'firestore' };
    } catch (err) {
      result = { connected: false, engine: 'firestore', error: err.message };
    }
  } else {
    try {
      const { getPool } = require('../../db');
      const pool = getPool();
      await pool.query('SELECT 1');
      result = { connected: true, engine: 'mysql' };
    } catch (err) {
      result = { connected: false, engine: 'mysql', error: err.message };
    }
  }

  lastHealthCache = {
    engine,
    result,
    expiresAt: now + HEALTH_CACHE_TTL_MS
  };
  return result;
}

module.exports = {
  getDbEngine,
  isFirestoreActive,
  checkActiveDbHealth
};
