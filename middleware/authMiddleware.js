/**
 * Compatibility Authentication Middleware Shim
 *
 * Delegates all route authentication and authorization cleanly to
 * Firebase Authentication token verification (`verifyFirebaseToken.js`).
 */

const {
  verifyFirebaseToken,
  optionalFirebaseAuth,
  requireRole,
  primeUserAuthCache,
  invalidateUserAuthCache,
  clearUserAuthCache
} = require('./verifyFirebaseToken');

module.exports = {
  verifyFirebaseToken,
  requireAuth: verifyFirebaseToken,
  optionalAuth: optionalFirebaseAuth,
  requireRole,
  primeUserAuthCache,
  invalidateUserAuthCache,
  clearUserAuthCache
};
