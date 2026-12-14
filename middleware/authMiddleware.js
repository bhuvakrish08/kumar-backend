/**
 * Preserved JWT Session Authentication & Authorization Middleware
 *
 * Uses HttpOnly JWT cookies (`dossier_session`) and verifies active user
 * ownership and role permissions against Firestore or MySQL.
 */

const jwt = require('jsonwebtoken');
const { getPool } = require('../db');
const { isFirestoreActive } = require('../src/services/dbEngine');
const { getUserById } = require('../src/services/firestore/firestoreService');

const COOKIE_NAME = 'dossier_session';
const USER_CACHE_TTL_MS = Number(process.env.AUTH_USER_CACHE_TTL_MS || 30000);
const USER_CACHE_MAX_SIZE = 1000;

const userCache = new Map(); // userId -> { user, expiresAt }
const inFlightUserFetches = new Map(); // userId -> Promise<user|null>

function invalidateUserAuthCache(userId) {
  if (userId === undefined || userId === null) return;
  const key = String(userId);
  userCache.delete(key);
  inFlightUserFetches.delete(key);
}

function clearUserAuthCache() {
  userCache.clear();
  inFlightUserFetches.clear();
}

function setCachedUser(key, user) {
  if (!user || USER_CACHE_TTL_MS <= 0) return;
  if (userCache.size >= USER_CACHE_MAX_SIZE) {
    const oldestKey = userCache.keys().next().value;
    if (oldestKey !== undefined) userCache.delete(oldestKey);
  }
  userCache.set(key, { user, expiresAt: Date.now() + USER_CACHE_TTL_MS });
}

function primeUserAuthCache(user) {
  if (!user || user.id === undefined || user.id === null) return;
  setCachedUser(String(user.id), user);
}

function getSecret() {
  if (!process.env.SESSION_SECRET) {
    throw new Error('FATAL SECURITY ERROR: SESSION_SECRET environment variable is missing');
  }
  return process.env.SESSION_SECRET;
}

async function fetchUserById(userId) {
  const key = String(userId);
  const now = Date.now();
  const cached = USER_CACHE_TTL_MS > 0 ? userCache.get(key) : null;
  if (cached && cached.expiresAt > now) {
    return cached.user;
  }
  if (cached) userCache.delete(key);

  if (inFlightUserFetches.has(key)) {
    return inFlightUserFetches.get(key);
  }

  const fetchPromise = (async () => {
    try {
      let user = null;
      if (isFirestoreActive()) {
        user = await getUserById(userId);
      } else {
        const pool = getPool();
        const [userRows] = await pool.query('SELECT * FROM users WHERE id = ? LIMIT 1', [userId]);
        user = userRows && userRows.length > 0 ? userRows[0] : null;
      }
      if (user) {
        setCachedUser(key, user);
      }
      return user;
    } finally {
      inFlightUserFetches.delete(key);
    }
  })();

  inFlightUserFetches.set(key, fetchPromise);
  return fetchPromise;
}

async function requireAuth(req, res, next) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');

  let token;
  try {
    token = req.cookies ? req.cookies[COOKIE_NAME] : null;
  } catch {
    return res.status(401).json({ error: 'Unauthorized: Invalid cookies' });
  }

  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required' });
  }

  try {
    const secret = getSecret();
    const decoded = jwt.verify(token, secret);
    if (!decoded || !decoded.id) {
      return res.status(401).json({ error: 'Unauthorized: Invalid session token' });
    }

    const dbUser = await fetchUserById(decoded.id);
    if (!dbUser) {
      res.clearCookie(COOKIE_NAME, { path: '/' });
      return res.status(401).json({ error: 'Unauthorized: Session user no longer exists. Please log in again.' });
    }

    req.user = {
      ...decoded,
      id: dbUser.id,
      username: dbUser.username,
      full_name: dbUser.full_name || decoded.full_name || null,
      email: dbUser.email || decoded.email || null,
      role: dbUser.role || (dbUser.is_demo_account ? 'demo' : 'owner'),
      is_demo_account: Boolean(dbUser.is_demo_account),
      phone_region: dbUser.phone_region || decoded.phone_region || null
    };
    return next();
  } catch (err) {
    if (err.message && err.message.includes('SESSION_SECRET environment variable is missing')) {
      return res.status(500).json({ error: err.message });
    }
    console.error('[authMiddleware] Session verification error:', err.message);
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired session' });
  }
}

function optionalAuth(req, res, next) {
  const token = req.cookies ? req.cookies[COOKIE_NAME] : null;
  if (token) {
    try {
      const secret = getSecret();
      const decoded = jwt.verify(token, secret);
      if (decoded && decoded.id) {
        req.user = decoded;
      }
    } catch {
      // Ignore invalid optional token
    }
  }
  next();
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
    const userRole = req.user.role || (req.user.is_demo_account ? 'demo' : 'owner');
    if (allowedRoles.length > 0 && !allowedRoles.includes(userRole)) {
      return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
    }
    return next();
  };
}

module.exports = {
  COOKIE_NAME,
  getSecret,
  requireAuth,
  optionalAuth,
  requireRole,
  primeUserAuthCache,
  invalidateUserAuthCache,
  clearUserAuthCache
};
