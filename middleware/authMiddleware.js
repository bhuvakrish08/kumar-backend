/**
 * Traditional JWT Authentication, RBAC, CSRF & Login Rate-Limit Middleware
 *
 * Verifies short-lived HttpOnly JWT access cookies (`dossier_session`),
 * supports optional Bearer fallback for non-cookie API clients, loads the latest
 * trusted user profile from Firestore/MySQL, enforces RBAC and active status,
 * and protects state-changing cookie requests against CSRF and brute-force attacks.
 */

const {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  getClearAccessCookieOptions,
  getClearRefreshCookieOptions
} = require('../config/jwt');
const { getPool } = require('../db');
const { isFirestoreActive } = require('../src/services/dbEngine');
const { getUserById } = require('../src/services/firestore/firestoreService');
const {
  isUserAccountDisabled,
  sanitizeUserForClient,
  verifyAccessToken,
  verifyCsrfToken
} = require('../utils/tokenUtils');

const USER_CACHE_TTL_MS = Number(process.env.AUTH_USER_CACHE_TTL_MS || 30000);
const USER_CACHE_MAX_SIZE = 1000;

const userCache = new Map(); // userId -> { user, expiresAt }
const inFlightUserFetches = new Map(); // userId -> Promise<user|null>

function setNoStoreHeaders(res) {
  if (res && typeof res.set === 'function') {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
  }
}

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

function setCachedUser(userKey, user) {
  if (!user || !userKey || USER_CACHE_TTL_MS <= 0) return;
  if (userCache.size >= USER_CACHE_MAX_SIZE) {
    const oldestKey = userCache.keys().next().value;
    if (oldestKey !== undefined) userCache.delete(oldestKey);
  }
  userCache.set(String(userKey), { user, expiresAt: Date.now() + USER_CACHE_TTL_MS });
}

function primeUserAuthCache(user) {
  if (!user || user.id === undefined || user.id === null) return;
  setCachedUser(String(user.id), user);
}

async function defaultFetchUserById(userId) {
  if (isFirestoreActive()) {
    return getUserById(userId);
  }
  const pool = getPool();
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ? LIMIT 1', [userId]);
  return rows && rows.length > 0 ? rows[0] : null;
}

async function fetchProfileCached(userId, userLoader) {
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

function extractAccessToken(req) {
  const cookieToken = req?.cookies ? req.cookies[ACCESS_COOKIE_NAME] : null;
  if (cookieToken && typeof cookieToken === 'string' && cookieToken.trim()) {
    return { token: cookieToken.trim(), source: 'cookie' };
  }

  const authHeader = req?.headers?.authorization || req?.headers?.Authorization;
  if (authHeader && typeof authHeader === 'string') {
    const parts = authHeader.trim().split(/\s+/);
    if (parts.length === 2 && parts[0].toLowerCase() === 'bearer' && parts[1]) {
      return { token: parts[1].trim(), source: 'bearer' };
    }
  }
  return { token: null, source: null };
}

function clearAuthCookiesOnResponse(req, res) {
  if (!res || typeof res.clearCookie !== 'function') return;
  try {
    res.clearCookie(ACCESS_COOKIE_NAME, getClearAccessCookieOptions(req));
    res.clearCookie(REFRESH_COOKIE_NAME, getClearRefreshCookieOptions(req));
  } catch {
    // Ignore cookie cleanup failure
  }
}

function createJwtAuthMiddleware({
  userLoader = defaultFetchUserById,
  useCache = true
} = {}) {
  async function verifyJWT(req, res, next) {
    setNoStoreHeaders(res);

    const { token, source } = extractAccessToken(req);
    if (!token) {
      console.warn(JSON.stringify({
        event: 'verifyJWT_diag',
        correlationId: req.correlationId || null,
        path: req.originalUrl || req.url,
        cookiePresent: Boolean(req?.cookies?.[ACCESS_COOKIE_NAME]),
        refreshCookiePresent: Boolean(req?.cookies?.[REFRESH_COOKIE_NAME]),
        bearerPresent: false,
        reason: 'missing_token'
      }));
      return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }

    let decoded;
    try {
      decoded = verifyAccessToken(token);
    } catch (err) {
      if (err.message && err.message.includes('FATAL SECURITY ERROR')) {
        return res.status(500).json({ error: 'Authentication service misconfigured' });
      }
      console.warn(JSON.stringify({
        event: 'verifyJWT_diag',
        correlationId: req.correlationId || null,
        path: req.originalUrl || req.url,
        authSource: source,
        reason: err.name || 'invalid_or_expired_jwt'
      }));
      return res.status(401).json({ error: 'Unauthorized: Invalid or expired session' });
    }

    try {
      const userProfile = useCache
        ? await fetchProfileCached(decoded.userId, userLoader)
        : await userLoader(decoded.userId);

      if (!userProfile) {
        clearAuthCookiesOnResponse(req, res);
        return res.status(401).json({ error: 'Unauthorized: Session user no longer exists' });
      }

      if (isUserAccountDisabled(userProfile)) {
        clearAuthCookiesOnResponse(req, res);
        return res.status(403).json({ error: 'Forbidden: Account is disabled or inactive' });
      }

      req.authSource = source;
      req.jwtPayload = decoded;
      req.user = sanitizeUserForClient(userProfile);
      return csrfProtection(req, res, next);
    } catch (err) {
      console.error('[authMiddleware] Profile lookup error:', err.message);
      return res.status(500).json({ error: 'Authentication verification failed' });
    }
  }

  async function optionalAuth(req, res, next) {
    const { token, source } = extractAccessToken(req);
    if (!token) return next();

    try {
      const decoded = verifyAccessToken(token);
      const userProfile = useCache
        ? await fetchProfileCached(decoded.userId, userLoader)
        : await userLoader(decoded.userId);

      if (userProfile && !isUserAccountDisabled(userProfile)) {
        req.authSource = source;
        req.jwtPayload = decoded;
        req.user = sanitizeUserForClient(userProfile);
      }
    } catch {
      // Optional authentication ignores invalid/expired tokens
    }
    return next();
  }

  return { verifyJWT, optionalAuth };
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

function getAllowedCorsOrigins() {
  const rawList = [
    process.env.CORS_ORIGIN || '',
    process.env.CLIENT_URL || '',
    'https://kumar-frontend--dossier-293fc.us-east4.hosted.app'
  ]
    .filter(Boolean)
    .join(',');
  return Array.from(
    new Set(
      rawList
        .split(',')
        .map((o) => o.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    )
  );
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

function extractRequestOrigin(req) {
  const origin = req?.headers?.origin;
  if (origin) return String(origin).trim().replace(/\/+$/, '');
  const referer = req?.headers?.referer;
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * CSRF protection for cookie-authenticated state-changing requests.
 * Checks strict Origin/Referer allowlist + cryptographic X-CSRF-Token (or
 * X-Requested-With header on refresh/logout when access session may be expired).
 */
function csrfProtection(req, res, next) {
  const method = String(req.method || 'GET').toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    return next();
  }

  const reqOrigin = extractRequestOrigin(req);
  if (reqOrigin && !isOriginAllowed(reqOrigin)) {
    return res.status(403).json({ error: 'Forbidden: Untrusted request origin' });
  }

  // Pure Bearer clients without cookies are not exposed to ambient browser cookie CSRF
  const hasAuthCookie = Boolean(
    req?.cookies?.[ACCESS_COOKIE_NAME] || req?.cookies?.[REFRESH_COOKIE_NAME]
  );
  if (!hasAuthCookie && req.authSource === 'bearer') {
    return next();
  }

  // If authenticated via cookie on protected route (req.user present), require valid cryptographic X-CSRF-Token
  if (req.user && hasAuthCookie) {
    const headerToken = req.headers?.['x-csrf-token'];
    if (!verifyCsrfToken(headerToken, req.user.id)) {
      return res.status(403).json({ error: 'Forbidden: Invalid or missing CSRF token' });
    }
    return next();
  }

  // Refresh/logout without active req.user: verify custom XMLHttpRequest header or CSRF token if cookies attached
  if (hasAuthCookie) {
    const customHdr = req.headers?.['x-requested-with'] || req.headers?.['x-csrf-token'];
    if (!customHdr) {
      return res.status(403).json({ error: 'Forbidden: Missing CSRF verification header' });
    }
  }

  return next();
}

// =========================================================================
// LOGIN RATE LIMITER (Fixed/Sliding Window by IP + Identifier)
// =========================================================================
const loginAttemptBuckets = new Map();

function resetLoginRateLimiter() {
  loginAttemptBuckets.clear();
}

function loginRateLimiter(req, res, next) {
  const windowMs = Number(process.env.LOGIN_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000);
  const maxAttempts = Number(process.env.LOGIN_RATE_LIMIT_MAX || 10);
  const ip = String(req.ip || req.headers?.['x-forwarded-for'] || 'unknown').split(',')[0].trim();
  const identifier = String(req.body?.username || req.body?.email || '').trim().toLowerCase();
  const key = identifier ? `${ip}::${identifier}` : `${ip}::anon`;

  const now = Date.now();
  const record = loginAttemptBuckets.get(key);
  if (!record || record.resetAt <= now) {
    loginAttemptBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return next();
  }

  record.count += 1;
  if (record.count > maxAttempts) {
    const retryAfterSec = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
    res.set('Retry-After', String(retryAfterSec));
    return res.status(429).json({
      error: 'Too many login attempts. Please wait a few minutes and try again.'
    });
  }

  if (loginAttemptBuckets.size > 5000) {
    for (const [k, v] of loginAttemptBuckets.entries()) {
      if (v.resetAt <= now) loginAttemptBuckets.delete(k);
    }
  }

  return next();
}

const defaultMiddleware = createJwtAuthMiddleware();

module.exports = {
  COOKIE_NAME: ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  verifyJWT: defaultMiddleware.verifyJWT,
  requireAuth: defaultMiddleware.verifyJWT,
  optionalAuth: defaultMiddleware.optionalAuth,
  createJwtAuthMiddleware,
  requireRole,
  csrfProtection,
  loginRateLimiter,
  resetLoginRateLimiter,
  getAllowedCorsOrigins,
  isOriginAllowed,
  primeUserAuthCache,
  invalidateUserAuthCache,
  clearUserAuthCache
};
