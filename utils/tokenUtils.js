/**
 * JWT Access/Refresh Token, SHA-256 Hashing, CSRF Signing & Profile Sanitization Utilities
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { getJwtConfig } = require('../config/jwt');

function isUserAccountDisabled(userProfile) {
  if (!userProfile) return true;
  if (userProfile.isActive === false || userProfile.isActive === 0) return true;
  if (userProfile.is_active === false || userProfile.is_active === 0) return true;
  const status = String(userProfile.status || '').trim().toLowerCase();
  return status === 'disabled' || status === 'inactive' || status === 'suspended';
}

function isValidBcryptHash(hash) {
  return typeof hash === 'string' && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(hash.trim());
}

function selectValidBcryptHash(userDoc) {
  if (!userDoc || typeof userDoc !== 'object') return null;
  for (const field of ['password_hash', 'password']) {
    const val = typeof userDoc[field] === 'string' ? userDoc[field].trim() : '';
    if (isValidBcryptHash(val)) return val;
  }
  return null;
}

function sanitizeUserForClient(userProfile) {
  if (!userProfile) return null;
  const disabled = isUserAccountDisabled(userProfile);
  const role = userProfile.role || (userProfile.is_demo_account ? 'demo' : 'owner');
  return {
    id: userProfile.id,
    userId: userProfile.id,
    username: userProfile.username || null,
    email: userProfile.email || null,
    name: userProfile.full_name || userProfile.name || userProfile.username || null,
    full_name: userProfile.full_name || userProfile.name || null,
    role,
    permissions: Array.isArray(userProfile.permissions) ? userProfile.permissions : [],
    status: userProfile.status || (disabled ? 'inactive' : 'active'),
    isActive: !disabled,
    is_demo_account: Boolean(userProfile.is_demo_account),
    phone_region: userProfile.phone_region || null
  };
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

function signAccessToken(user) {
  const { jwtSecret, jwtExpiresIn } = getJwtConfig();
  const role = user.role || (user.is_demo_account ? 'demo' : 'owner');
  const payload = {
    userId: user.id,
    role,
    tokenType: 'access',
    jti: crypto.randomUUID()
  };
  return jwt.sign(payload, jwtSecret, { expiresIn: jwtExpiresIn });
}

function signRefreshToken({ userId, jti = crypto.randomUUID(), familyId = crypto.randomUUID() }) {
  const { jwtRefreshSecret, jwtRefreshExpiresIn } = getJwtConfig();
  const payload = {
    userId,
    jti,
    familyId,
    tokenType: 'refresh'
  };
  const token = jwt.sign(payload, jwtRefreshSecret, { expiresIn: jwtRefreshExpiresIn });
  return { token, jti, familyId };
}

function verifyAccessToken(token) {
  const { jwtSecret } = getJwtConfig();
  const decoded = jwt.verify(token, jwtSecret);
  if (!decoded || decoded.tokenType !== 'access' || decoded.userId === undefined || decoded.userId === null) {
    const err = new Error('Invalid access token payload');
    err.name = 'JsonWebTokenError';
    throw err;
  }
  return decoded;
}

function verifyRefreshToken(token) {
  const { jwtRefreshSecret } = getJwtConfig();
  const decoded = jwt.verify(token, jwtRefreshSecret);
  if (
    !decoded ||
    decoded.tokenType !== 'refresh' ||
    decoded.userId === undefined ||
    decoded.userId === null ||
    !decoded.jti ||
    !decoded.familyId
  ) {
    const err = new Error('Invalid refresh token payload');
    err.name = 'JsonWebTokenError';
    throw err;
  }
  return decoded;
}

/**
 * Generates an HMAC-SHA256 CSRF token bound to the authenticated userId.
 * Safe across stateless Cloud Run instances when stored in client memory and
 * sent via X-CSRF-Token on state-changing cookie-authenticated requests.
 */
function generateCsrfToken(userId) {
  const { jwtSecret } = getJwtConfig();
  const issuedAt = String(Date.now());
  const nonce = crypto.randomBytes(16).toString('hex');
  const data = `${String(userId)}.${issuedAt}.${nonce}`;
  const sig = crypto.createHmac('sha256', jwtSecret).update(data).digest('hex');
  return `${data}.${sig}`;
}

function verifyCsrfToken(csrfToken, expectedUserId, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  if (!csrfToken || typeof csrfToken !== 'string') return false;
  const parts = csrfToken.split('.');
  if (parts.length !== 4) return false;
  const [uid, issuedAtStr, nonce, sig] = parts;
  if (!uid || !issuedAtStr || !nonce || !sig) return false;
  if (String(uid) !== String(expectedUserId)) return false;

  const issuedAt = Number(issuedAtStr);
  if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > maxAgeMs) return false;

  const { jwtSecret } = getJwtConfig();
  const data = `${uid}.${issuedAtStr}.${nonce}`;
  const expectedSig = crypto.createHmac('sha256', jwtSecret).update(data).digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  isUserAccountDisabled,
  isValidBcryptHash,
  selectValidBcryptHash,
  sanitizeUserForClient,
  hashToken,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  generateCsrfToken,
  verifyCsrfToken
};
