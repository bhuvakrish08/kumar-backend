/**
 * Database Engine Selector & Health Check Helper
 *
 * Selects 'firestore' (target Firebase/Cloud Run database) or 'mysql' (legacy/rollback DB).
 * Priority:
 *   1. Explicit DB_ENGINE env var ('firestore' | 'mysql')
 *   2. 'firestore' automatically when Firebase Admin / Emulator / Cloud Run ADC is configured
 *   3. 'mysql' fallback when running locally without Firebase credentials
 */

const { isFirebaseConfigured, getDb } = require('../../config/firebase');

let warnedInvalidEngine = false;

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
  if (engine === 'firestore') {
    try {
      const db = getDb();
      await db.collection('system').doc('health_probe').get();
      return { connected: true, engine: 'firestore' };
    } catch (err) {
      return { connected: false, engine: 'firestore', error: err.message };
    }
  }

  try {
    const { getPool } = require('../../db');
    const pool = getPool();
    await pool.query('SELECT 1');
    return { connected: true, engine: 'mysql' };
  } catch (err) {
    return { connected: false, engine: 'mysql', error: err.message };
  }
}

module.exports = {
  getDbEngine,
  isFirestoreActive,
  checkActiveDbHealth
};
