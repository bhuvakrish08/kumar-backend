/**
 * Firebase ID Token Verification & Authorization Middleware
 *
 * Verifies Firebase Authentication ID tokens via Firebase Admin SDK,
 * loads the trusted user profile from Firestore (or MySQL fallback),
 * enforces account active status, attaches normalized `req.user`, and
 * preserves existing RBAC via `requireRole`.
 */

const { getFirebaseAuth } = require('../config/firebase');
const { getPool } = require('../db');
const { isFirestoreActive } = require('../src/services/dbEngine');
const { getUserByFirebaseUid } = require('../src/services/firestore/firestoreService');

const USER_CACHE_TTL_MS = Number(process.env.AUTH_USER_CACHE_TTL_MS || 30000);
const USER_CACHE_MAX_SIZE = 1000;

const userCache = new Map(); // uid -> { user, expiresAt }
const inFlightUserFetches = new Map(); // uid -> Promise<user|null>

function setNoStoreHeaders(res) {
  if (res && typeof res.set === 'function') {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
  }
}

function invalidateUserAuthCache(uidOrId) {
  if (uidOrId === undefined || uidOrId === null) return;
  const key = String(uidOrId);
  userCache.delete(key);
  inFlightUserFetches.delete(key);
  // Also purge any cached entry matching numeric application user.id
  for (const [cacheKey, entry] of userCache.entries()) {
    if (entry?.user && String(entry.user.id) === key) {
      userCache.delete(cacheKey);
    }
  }
}

function clearUserAuthCache() {
  userCache.clear();
  inFlightUserFetches.clear();
}

function setCachedUser(uidKey, user) {
  if (!user || !uidKey || USER_CACHE_TTL_MS <= 0) return;
  if (userCache.size >= USER_CACHE_MAX_SIZE) {
    const oldestKey = userCache.keys().next().value;
    if (oldestKey !== undefined) userCache.delete(oldestKey);
  }
  userCache.set(String(uidKey), { user, expiresAt: Date.now() + USER_CACHE_TTL_MS });
}

function primeUserAuthCache(user) {
  if (!user) return;
  const key = user.firebase_uid || user.uid;
  if (key) {
    setCachedUser(String(key), user);
  }
}

async function defaultFetchUserByFirebaseUid(uid) {
  if (isFirestoreActive()) {
    return getUserByFirebaseUid(uid);
  }
  const pool = getPool();
  const [rows] = await pool.query('SELECT * FROM users WHERE firebase_uid = ? LIMIT 1', [uid]);
  return rows && rows.length > 0 ? rows[0] : null;
}

function isUserAccountDisabled(userProfile) {
  if (!userProfile) return true;
  if (userProfile.isActive === false || userProfile.isActive === 0) return true;
  const status = String(userProfile.status || '').trim().toLowerCase();
  return status === 'disabled' || status === 'inactive' || status === 'suspended';
}

function buildTrustedReqUser(decodedToken, userProfile) {
  return {
    uid: decodedToken.uid,
    id: userProfile.id,
    email: decodedToken.email || userProfile.email || null,
    username: userProfile.username || null,
    name: userProfile.full_name || userProfile.name || userProfile.username || null,
    full_name: userProfile.full_name || userProfile.name || null,
    role: userProfile.role || (userProfile.is_demo_account ? 'demo' : 'owner'),
    permissions: Array.isArray(userProfile.permissions) ? userProfile.permissions : [],
    status: userProfile.status || (isUserAccountDisabled(userProfile) ? 'inactive' : 'active'),
    isActive: !isUserAccountDisabled(userProfile),
    is_demo_account: Boolean(userProfile.is_demo_account),
    phone_region: userProfile.phone_region || null
  };
}

function extractBearerToken(req) {
  const authHeader = req?.headers?.authorization || req?.headers?.Authorization;
  if (!authHeader || typeof authHeader !== 'string') {
    return { token: null, error: 'Missing Authorization header' };
  }
  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer' || !parts[1]) {
    return { token: null, error: 'Invalid Authorization Bearer format' };
  }
  return { token: parts[1], error: null };
}

async function fetchProfileCached(uid, userLoader) {
  const key = String(uid);
  const now = Date.now();
  const cached = USER_CACHE_TTL_MS > 0 ? userCache.get(key) : null;
  if (cached && cached.expiresAt > now) {
    return cached.user;
  }
  if (cached) userCache.delete(key);

  if (inFlightUserFetches.has(key)) {
    return inFlightUserFetches.get(key);
  }

  const promise = (async () => {
    try {
      const profile = await userLoader(key);
      if (profile) {
        setCachedUser(key, profile);
      }
      return profile;
    } finally {
      inFlightUserFetches.delete(key);
    }
  })();

  inFlightUserFetches.set(key, promise);
  return promise;
}

function createFirebaseAuthMiddleware({
  authProvider = () => getFirebaseAuth(),
  userLoader = defaultFetchUserByFirebaseUid,
  checkRevoked = process.env.FIREBASE_CHECK_REVOKED !== 'false',
  useCache = true
} = {}) {
  async function verifyTokenCore(token) {
    const auth = authProvider();
    const decodedToken = await auth.verifyIdToken(token, checkRevoked);
    if (!decodedToken || !decodedToken.uid) {
      const err = new Error('Invalid Firebase ID token');
      err.code = 'auth/invalid-id-token';
      throw err;
    }
    // Defensive check in case token came from an emulator/mock that passes disabled claim
    if (decodedToken.disabled === true) {
      const err = new Error('User account is disabled');
      err.code = 'auth/user-disabled';
      throw err;
    }
    return decodedToken;
  }

  function mapVerifyError(err, res) {
    const code = String(err?.code || '');
    if (code === 'auth/user-disabled') {
      return res.status(403).json({ error: 'Forbidden: Firebase user account is disabled' });
    }
    if (code === 'auth/id-token-expired') {
      return res.status(401).json({ error: 'Unauthorized: Firebase ID token expired' });
    }
    if (code === 'auth/id-token-revoked') {
      return res.status(401).json({ error: 'Unauthorized: Session has been revoked' });
    }
    console.error('[verifyFirebaseToken] Token verification failed:', code || err.message);
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired authentication token' });
  }

  async function verifyFirebaseTokenOnly(req, res, next) {
    setNoStoreHeaders(res);

    const { token, error: formatError } = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: `Unauthorized: ${formatError}` });
    }

    try {
      req.firebaseToken = await verifyTokenCore(token);
      return next();
    } catch (err) {
      return mapVerifyError(err, res);
    }
  }

  async function verifyFirebaseToken(req, res, next) {
    setNoStoreHeaders(res);

    const { token, error: formatError } = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: `Unauthorized: ${formatError}` });
    }

    let decodedToken;
    try {
      decodedToken = await verifyTokenCore(token);
    } catch (err) {
      return mapVerifyError(err, res);
    }

    try {
      const userProfile = useCache
        ? await fetchProfileCached(decodedToken.uid, userLoader)
        : await userLoader(decodedToken.uid);

      if (!userProfile) {
        return res.status(401).json({ error: 'Unauthorized: User profile not found' });
      }

      if (isUserAccountDisabled(userProfile)) {
        return res.status(403).json({ error: 'Forbidden: Account is disabled or inactive' });
      }

      req.firebaseToken = decodedToken;
      req.user = buildTrustedReqUser(decodedToken, userProfile);
      return next();
    } catch (err) {
      console.error('[verifyFirebaseToken] Profile lookup error:', err.message);
      return res.status(500).json({ error: 'Authentication verification failed' });
    }
  }

  async function optionalFirebaseAuth(req, res, next) {
    const { token } = extractBearerToken(req);
    if (!token) {
      return next();
    }

    try {
      const decodedToken = await verifyTokenCore(token);
      const userProfile = useCache
        ? await fetchProfileCached(decodedToken.uid, userLoader)
        : await userLoader(decodedToken.uid);

      if (userProfile && !isUserAccountDisabled(userProfile)) {
        req.firebaseToken = decodedToken;
        req.user = buildTrustedReqUser(decodedToken, userProfile);
      }
    } catch {
      // Optional authentication ignores invalid/expired tokens
    }
    return next();
  }

  return { verifyFirebaseToken, verifyFirebaseTokenOnly, optionalFirebaseAuth };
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

const defaultMiddleware = createFirebaseAuthMiddleware();

module.exports = {
  verifyFirebaseToken: defaultMiddleware.verifyFirebaseToken,
  verifyFirebaseTokenOnly: defaultMiddleware.verifyFirebaseTokenOnly,
  optionalFirebaseAuth: defaultMiddleware.optionalFirebaseAuth,
  createFirebaseAuthMiddleware,
  requireRole,
  primeUserAuthCache,
  invalidateUserAuthCache,
  clearUserAuthCache,
  isUserAccountDisabled,
  extractBearerToken,
  buildTrustedReqUser
};
