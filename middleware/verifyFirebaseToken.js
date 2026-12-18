/**
 * Firebase ID Token Verification & Authorization Middleware
 *
 * Verifies Firebase Authentication ID tokens via Firebase Admin SDK (`verifyIdToken`),
 * loads the trusted user profile from Firestore (or MySQL fallback) mapped via
 * `firebase_uid`, validates active status, attaches `req.auth` (verified Firebase identity)
 * and `req.user` (trusted application profile), and enforces RBAC via `requireRole`.
 */

const { getFirebaseAuth, getProjectId, isEmulatorMode } = require('../config/firebase');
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
  const isDisabled = isUserAccountDisabled(userProfile);
  return {
    uid: decodedToken.uid,
    id: userProfile.id,
    email: decodedToken.email || userProfile.email || null,
    username: userProfile.username || null,
    name: userProfile.full_name || userProfile.name || userProfile.username || null,
    full_name: userProfile.full_name || userProfile.name || null,
    role: userProfile.role || (userProfile.is_demo_account ? 'demo' : 'owner'),
    permissions: Array.isArray(userProfile.permissions) ? userProfile.permissions : [],
    status: userProfile.status || (isDisabled ? 'inactive' : 'active'),
    isActive: !isDisabled,
    is_demo_account: Boolean(userProfile.is_demo_account),
    phone_region: userProfile.phone_region || null,
    timezone: userProfile.timezone || 'UTC'
  };
}

function buildReqAuth(decodedToken) {
  return {
    uid: decodedToken.uid,
    email: decodedToken.email || null,
    email_verified: Boolean(decodedToken.email_verified),
    auth_time: decodedToken.auth_time || null,
    iss: decodedToken.iss || null,
    aud: decodedToken.aud || null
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
  return { token: parts[1].trim(), error: null };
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
  checkRevoked = process.env.FIREBASE_CHECK_REVOKED === 'true',
  expectedProjectId = getProjectId(),
  useCache = true
} = {}) {
  async function verifyTokenCore(token, overrideCheckRevoked = undefined) {
    const auth = authProvider();
    const shouldCheckRevoked = overrideCheckRevoked !== undefined ? overrideCheckRevoked : checkRevoked;
    const decodedToken = await auth.verifyIdToken(token, shouldCheckRevoked);
    if (!decodedToken || !decodedToken.uid) {
      const err = new Error('Invalid Firebase ID token');
      err.code = 'auth/invalid-id-token';
      throw err;
    }
    if (
      !isEmulatorMode() &&
      expectedProjectId &&
      decodedToken.aud &&
      decodedToken.aud !== expectedProjectId
    ) {
      const err = new Error('Firebase ID token audience does not match project');
      err.code = 'auth/invalid-id-token';
      throw err;
    }
    if (
      !isEmulatorMode() &&
      expectedProjectId &&
      decodedToken.iss &&
      decodedToken.iss !== `https://securetoken.google.com/${expectedProjectId}`
    ) {
      const err = new Error('Firebase ID token issuer does not match project');
      err.code = 'auth/invalid-id-token';
      throw err;
    }
    if (decodedToken.disabled === true) {
      const err = new Error('User account is disabled');
      err.code = 'auth/user-disabled';
      throw err;
    }
    return decodedToken;
  }

  function mapVerifyError(err, res) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    if (code === 'auth/user-disabled') {
      return res.status(403).json({ error: 'Forbidden: Firebase user account is disabled', code: 'USER_DISABLED' });
    }
    if (code === 'auth/id-token-expired') {
      return res.status(401).json({ error: 'Unauthorized: Firebase ID token expired', code: 'TOKEN_EXPIRED' });
    }
    if (code === 'auth/id-token-revoked') {
      return res.status(401).json({ error: 'Unauthorized: Session has been revoked', code: 'TOKEN_REVOKED' });
    }
    if (code === 'auth/user-not-found') {
      return res.status(401).json({ error: 'Unauthorized: Firebase user no longer exists', code: 'FIREBASE_USER_NOT_FOUND' });
    }
    if (
      code === 'auth/insufficient-permission' ||
      code === 'auth/invalid-credential' ||
      code === 'auth/project-not-found' ||
      code === 'auth/internal-error' ||
      code.startsWith('app/') ||
      /insufficient permission|PERMISSION_DENIED/i.test(msg)
    ) {
      console.error('[verifyFirebaseToken] Admin SDK infrastructure error:', code || msg);
      return res.status(503).json({ error: 'Authentication service unavailable', code: 'FIREBASE_AUTH_UNAVAILABLE' });
    }
    console.warn('[verifyFirebaseToken] Token verification failed:', code || 'unknown');
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired authentication token' });
  }

  async function verifyFirebaseTokenOnly(req, res, next) {
    setNoStoreHeaders(res);

    const { token, error: formatError } = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: `Unauthorized: ${formatError}` });
    }

    try {
      const decodedToken = await verifyTokenCore(token);
      req.firebaseToken = decodedToken;
      req.auth = buildReqAuth(decodedToken);
      return next();
    } catch (err) {
      return mapVerifyError(err, res);
    }
  }

  async function verifyWithProfile(req, res, next, overrideCheckRevoked = undefined) {
    setNoStoreHeaders(res);

    const { token, error: formatError } = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: `Unauthorized: ${formatError}` });
    }

    let decodedToken;
    try {
      decodedToken = await verifyTokenCore(token, overrideCheckRevoked);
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
      req.auth = buildReqAuth(decodedToken);
      req.user = buildTrustedReqUser(decodedToken, userProfile);
      return next();
    } catch (err) {
      console.error('[verifyFirebaseToken] Profile lookup error:', err.message);
      return res.status(500).json({ error: 'Authentication verification failed' });
    }
  }

  function verifyFirebaseToken(req, res, next) {
    return verifyWithProfile(req, res, next);
  }

  function verifyFirebaseTokenStrict(req, res, next) {
    return verifyWithProfile(req, res, next, true);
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
        req.auth = buildReqAuth(decodedToken);
        req.user = buildTrustedReqUser(decodedToken, userProfile);
      }
    } catch {
      // Optional authentication ignores invalid/expired tokens
    }
    return next();
  }

  return {
    verifyFirebaseToken,
    verifyFirebaseTokenStrict,
    verifyFirebaseTokenOnly,
    optionalFirebaseAuth
  };
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
    if (allowedRoles.length > 0 && !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden: Insufficient role permissions' });
    }
    return next();
  };
}

function requirePermission(...requiredPermissions) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
    const userPerms = Array.isArray(req.user.permissions) ? req.user.permissions : [];
    if (req.user.role === 'owner' && requiredPermissions.length === 0) {
      return next();
    }
    if (requiredPermissions.length > 0 && !requiredPermissions.every((p) => userPerms.includes(p))) {
      return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
    }
    return next();
  };
}

let cachedCorsKey = null;
let cachedCorsOrigins = null;

function getAllowedCorsOrigins() {
  const cacheKey = `${process.env.CORS_ORIGIN || ''}|${process.env.CLIENT_URL || ''}`;
  if (cachedCorsOrigins && cachedCorsKey === cacheKey) {
    return cachedCorsOrigins;
  }
  const rawList = [
    process.env.CORS_ORIGIN || '',
    process.env.CLIENT_URL || '',
    'https://kumar-frontend--dossier-293fc.us-east4.hosted.app'
  ]
    .filter(Boolean)
    .join(',');
  cachedCorsOrigins = Array.from(
    new Set(
      rawList
        .split(',')
        .map((o) => o.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    )
  );
  cachedCorsKey = cacheKey;
  return cachedCorsOrigins;
}

function isOriginAllowed(origin) {
  if (!origin) return true;
  const cleanOrigin = String(origin).trim().replace(/\/+$/, '');
  const allowed = getAllowedCorsOrigins();
  if (allowed.includes(cleanOrigin)) return true;
  if (
    process.env.NODE_ENV !== 'production' &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cleanOrigin)
  ) {
    return true;
  }
  return false;
}

const defaultMiddleware = createFirebaseAuthMiddleware();

module.exports = {
  verifyFirebaseToken: defaultMiddleware.verifyFirebaseToken,
  verifyFirebaseTokenStrict: defaultMiddleware.verifyFirebaseTokenStrict,
  verifyFirebaseTokenOnly: defaultMiddleware.verifyFirebaseTokenOnly,
  optionalFirebaseAuth: defaultMiddleware.optionalFirebaseAuth,
  requireAuth: defaultMiddleware.verifyFirebaseToken,
  requireRole,
  requirePermission,
  createFirebaseAuthMiddleware,
  buildTrustedReqUser,
  buildReqAuth,
  isUserAccountDisabled,
  extractBearerToken,
  getAllowedCorsOrigins,
  isOriginAllowed,
  setNoStoreHeaders,
  primeUserAuthCache,
  invalidateUserAuthCache,
  clearUserAuthCache
};
