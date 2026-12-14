/**
 * JWT & HttpOnly Cookie Configuration (backend/config/jwt.js)
 *
 * Reads signing secrets and expiration windows from environment variables only.
 * Never hardcodes fallback secrets in source control.
 */

const ACCESS_COOKIE_NAME = 'dossier_session';
const REFRESH_COOKIE_NAME = 'dossier_refresh';

function parseDurationMs(value, fallbackMs) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value * 1000;
  }
  const str = String(value || '').trim();
  if (!str) return fallbackMs;
  if (/^\d+$/.test(str)) {
    return Number(str) * 1000;
  }
  const match = str.match(/^(\d+)\s*(ms|s|m|h|d)$/i);
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000
  };
  return amount * (multipliers[unit] || 1000);
}

function getJwtSecret() {
  const secret = (process.env.JWT_SECRET || '').trim();
  if (!secret || secret.length < 32) {
    const err = new Error('FATAL SECURITY ERROR: JWT_SECRET environment variable is missing or too short');
    err.statusCode = 500;
    throw err;
  }
  return secret;
}

function getJwtRefreshSecret() {
  const secret = (process.env.JWT_REFRESH_SECRET || '').trim();
  if (!secret || secret.length < 32) {
    const err = new Error('FATAL SECURITY ERROR: JWT_REFRESH_SECRET environment variable is missing or too short');
    err.statusCode = 500;
    throw err;
  }
  return secret;
}

function getJwtConfig() {
  const accessExpiresIn = (process.env.JWT_EXPIRES_IN || '15m').trim();
  const refreshExpiresIn = (process.env.JWT_REFRESH_EXPIRES_IN || '7d').trim();
  return {
    jwtSecret: getJwtSecret(),
    jwtExpiresIn: accessExpiresIn,
    jwtRefreshSecret: getJwtRefreshSecret(),
    jwtRefreshExpiresIn: refreshExpiresIn,
    accessMaxAgeMs: parseDurationMs(accessExpiresIn, 15 * 60 * 1000),
    refreshMaxAgeMs: parseDurationMs(refreshExpiresIn, 7 * 24 * 60 * 60 * 1000)
  };
}

function isSecureCookieContext(req) {
  if (process.env.COOKIE_SECURE === 'true') return true;
  if (process.env.COOKIE_SECURE === 'false') return false;
  if (process.env.NODE_ENV === 'production') return true;
  if (req && (req.secure || req.headers?.['x-forwarded-proto'] === 'https')) {
    return true;
  }
  return false;
}

function getCookieDomain() {
  const domain = (process.env.COOKIE_DOMAIN || '').trim();
  return domain || undefined;
}

function buildCookieBaseOptions(req, pathName = '/') {
  const secure = isSecureCookieContext(req);
  const opts = {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    path: pathName
  };
  const domain = getCookieDomain();
  if (domain) opts.domain = domain;
  return opts;
}

function getAccessCookieOptions(req) {
  const { accessMaxAgeMs } = getJwtConfig();
  return {
    ...buildCookieBaseOptions(req, '/'),
    maxAge: accessMaxAgeMs
  };
}

function getRefreshCookieOptions(req) {
  const { refreshMaxAgeMs } = getJwtConfig();
  return {
    ...buildCookieBaseOptions(req, '/api/v1/auth'),
    maxAge: refreshMaxAgeMs
  };
}

function getClearAccessCookieOptions(req) {
  return buildCookieBaseOptions(req, '/');
}

function getClearRefreshCookieOptions(req) {
  return buildCookieBaseOptions(req, '/api/v1/auth');
}

module.exports = {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  parseDurationMs,
  getJwtSecret,
  getJwtRefreshSecret,
  getJwtConfig,
  isSecureCookieContext,
  getAccessCookieOptions,
  getRefreshCookieOptions,
  getClearAccessCookieOptions,
  getClearRefreshCookieOptions
};
