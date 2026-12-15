/**
 * Traditional JWT + HttpOnly Cookie Authentication Controller
 *
 * Handles bcrypt credential verification, JWT access & rotating refresh token
 * issuance via HttpOnly cookies, Firestore session revocation, registration,
 * profile/credential updates, and Brevo OTP password resets.
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  getJwtConfig,
  isSecureCookieContext,
  getAccessCookieOptions,
  getRefreshCookieOptions,
  getClearAccessCookieOptions,
  getClearRefreshCookieOptions
} = require('../config/jwt');
const { getPool } = require('../db');
const { isFirestoreActive } = require('../src/services/dbEngine');
const {
  getUserById,
  getUserByUsernameOrEmail,
  getUserByEmail,
  createUser,
  updateUserFields,
  updateUserPasswordHash,
  createPasswordReset,
  getLatestPasswordReset,
  markPasswordResetUsed,
  createRefreshTokenRecord,
  rotateRefreshTokenRecord,
  revokeRefreshTokenRecord,
  revokeRefreshTokenFamily,
  revokeAllUserRefreshTokens
} = require('../src/services/firestore/firestoreService');
const {
  isUserAccountDisabled,
  selectValidBcryptHash,
  sanitizeUserForClient,
  hashToken,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
  generateCsrfToken
} = require('../utils/tokenUtils');
const {
  primeUserAuthCache,
  invalidateUserAuthCache
} = require('../middleware/authMiddleware');
const brevo = require('../lib/brevo');

// Valid bcrypt hash used for constant-time rejection when a username/email is unknown
const DUMMY_BCRYPT_HASH = '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

function applyNoStoreHeaders(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
}

function clearSessionCookies(req, res) {
  res.clearCookie(ACCESS_COOKIE_NAME, getClearAccessCookieOptions(req));
  res.clearCookie(REFRESH_COOKIE_NAME, getClearRefreshCookieOptions(req));
}

async function fetchUserByIdentifier(identifier) {
  if (isFirestoreActive()) {
    return getUserByUsernameOrEmail(identifier);
  }
  const clean = String(identifier || '').trim();
  const pool = getPool();
  const [rows] = await pool.query(
    'SELECT * FROM users WHERE username = ? OR email = ? LIMIT 1',
    [clean, clean.toLowerCase()]
  );
  return rows && rows.length > 0 ? rows[0] : null;
}

async function fetchUserByIdActiveEngine(userId) {
  if (isFirestoreActive()) {
    return getUserById(userId);
  }
  const pool = getPool();
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ? LIMIT 1', [userId]);
  return rows && rows.length > 0 ? rows[0] : null;
}

async function issueAuthSession(req, res, user, familyId = undefined) {
  const { refreshMaxAgeMs } = getJwtConfig();
  const accessToken = signAccessToken(user);
  const refresh = signRefreshToken({ userId: user.id, familyId });
  const expiresAt = new Date(Date.now() + refreshMaxAgeMs).toISOString();

  if (isFirestoreActive()) {
    await createRefreshTokenRecord({
      jti: refresh.jti,
      userId: user.id,
      familyId: refresh.familyId,
      tokenHash: hashToken(refresh.token),
      expiresAt
    });
  }

  res.cookie(ACCESS_COOKIE_NAME, accessToken, getAccessCookieOptions(req));
  res.cookie(REFRESH_COOKIE_NAME, refresh.token, getRefreshCookieOptions(req));
  primeUserAuthCache(user);

  return {
    user: sanitizeUserForClient(user),
    csrfToken: generateCsrfToken(user.id)
  };
}

// ======================================================
// POST /api/v1/auth/login
// ======================================================
async function login(req, res) {
  applyNoStoreHeaders(res);
  try {
    const rawIdentifier = req.body?.username || req.body?.email || '';
    const rawPassword = req.body?.password || '';
    const identifier = String(rawIdentifier).trim();
    const password = String(rawPassword);

    if (!identifier || !password) {
      return res.status(400).json({ error: 'Username/email and password are required' });
    }

    const user = await fetchUserByIdentifier(identifier);
    if (!user) {
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (isUserAccountDisabled(user)) {
      return res.status(403).json({ error: 'Account is disabled or inactive' });
    }

    const validHash = selectValidBcryptHash(user);
    if (!validHash) {
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const passwordMatches = await bcrypt.compare(password, validHash);
    if (!passwordMatches) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const sessionPayload = await issueAuthSession(req, res, user);
    console.info(JSON.stringify({
      event: 'auth_login_diag',
      correlationId: req.correlationId || null,
      userId: user.id,
      role: sessionPayload.user?.role,
      cookiesIssued: true,
      secureCookieContext: isSecureCookieContext(req),
      hasCsrfToken: Boolean(sessionPayload.csrfToken)
    }));
    return res.status(200).json({
      message: 'Logged in successfully',
      ...sessionPayload
    });
  } catch (err) {
    console.error('[authController] Login error:', err.message);
    return res.status(err.statusCode || 500).json({ error: err.statusCode === 500 ? 'Authentication service error' : (err.message || 'Login failed') });
  }
}

// ======================================================
// POST /api/v1/auth/register
// ======================================================
async function register(req, res) {
  applyNoStoreHeaders(res);
  try {
    const { username, name, full_name, email, mobile, mobile_no, password, phone_region } = req.body || {};
    const trimmedUsername = String(username || '').trim();
    const trimmedEmail = String(email || '').trim().toLowerCase();
    const trimmedMobile = String(mobile_no || mobile || '').trim();
    const trimmedName = String(full_name || name || trimmedUsername).trim();
    const rawPassword = String(password || '');
    const cleanRegion = phone_region ? String(phone_region).trim().toUpperCase().slice(0, 2) : null;

    if (!trimmedUsername || !trimmedEmail || !rawPassword) {
      return res.status(400).json({ error: 'Username, email, and password are required' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }
    if (rawPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long' });
    }

    const passwordHash = await bcrypt.hash(rawPassword, 10);

    let createdUser;
    if (isFirestoreActive()) {
      createdUser = await createUser({
        username: trimmedUsername,
        name: trimmedName,
        full_name: trimmedName,
        email: trimmedEmail,
        mobile_no: trimmedMobile || null,
        password_hash: passwordHash,
        phone_region: cleanRegion
      });
    } else {
      const pool = getPool();
      const [dupRows] = await pool.query(
        'SELECT id FROM users WHERE username = ? OR email = ? LIMIT 1',
        [trimmedUsername, trimmedEmail]
      );
      if (dupRows && dupRows.length > 0) {
        return res.status(400).json({ error: 'A user with this username or email already exists' });
      }
      const [insertRes] = await pool.query(
        `INSERT INTO users (username, name, full_name, email, mobile_no, password, password_hash, phone_region, role, status, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'owner', 'active', 1)`,
        [trimmedUsername, trimmedName, trimmedName, trimmedEmail, trimmedMobile || null, passwordHash, passwordHash, cleanRegion]
      );
      createdUser = {
        id: insertRes.insertId,
        username: trimmedUsername,
        name: trimmedName,
        full_name: trimmedName,
        email: trimmedEmail,
        mobile_no: trimmedMobile || null,
        phone_region: cleanRegion,
        role: 'owner',
        permissions: [],
        status: 'active',
        isActive: true
      };
    }

    const sessionPayload = await issueAuthSession(req, res, createdUser);
    return res.status(201).json({
      message: 'Registered successfully',
      ...sessionPayload
    });
  } catch (err) {
    console.error('[authController] Registration error:', err.message);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Server error during registration' });
  }
}

// ======================================================
// POST /api/v1/auth/refresh
// Rotates refresh token and issues fresh HttpOnly access & refresh cookies
// ======================================================
async function refresh(req, res) {
  applyNoStoreHeaders(res);
  try {
    const rawRefresh = req.cookies ? req.cookies[REFRESH_COOKIE_NAME] : null;
    if (!rawRefresh || typeof rawRefresh !== 'string') {
      clearSessionCookies(req, res);
      return res.status(401).json({ error: 'Unauthorized: Refresh token missing' });
    }

    let decoded;
    try {
      decoded = verifyRefreshToken(rawRefresh.trim());
    } catch {
      clearSessionCookies(req, res);
      return res.status(401).json({ error: 'Unauthorized: Invalid or expired refresh token' });
    }

    const user = await fetchUserByIdActiveEngine(decoded.userId);
    if (!user) {
      if (isFirestoreActive()) {
        await revokeRefreshTokenFamily(decoded.familyId, 'user_missing').catch(() => {});
      }
      clearSessionCookies(req, res);
      return res.status(401).json({ error: 'Unauthorized: User account not found' });
    }

    if (isUserAccountDisabled(user)) {
      if (isFirestoreActive()) {
        await revokeRefreshTokenFamily(decoded.familyId, 'user_disabled').catch(() => {});
      }
      clearSessionCookies(req, res);
      return res.status(403).json({ error: 'Forbidden: Account is disabled or inactive' });
    }

    const { refreshMaxAgeMs } = getJwtConfig();
    const nextRefresh = signRefreshToken({ userId: user.id, familyId: decoded.familyId });
    const nextExpiresAt = new Date(Date.now() + refreshMaxAgeMs).toISOString();

    if (isFirestoreActive()) {
      const rotation = await rotateRefreshTokenRecord(
        decoded.jti,
        hashToken(rawRefresh.trim()),
        {
          jti: nextRefresh.jti,
          userId: user.id,
          familyId: nextRefresh.familyId,
          tokenHash: hashToken(nextRefresh.token),
          expiresAt: nextExpiresAt
        }
      );

      if (!rotation.ok) {
        clearSessionCookies(req, res);
        return res.status(401).json({ error: 'Unauthorized: Refresh session invalid or revoked' });
      }
    }

    const nextAccess = signAccessToken(user);
    res.cookie(ACCESS_COOKIE_NAME, nextAccess, getAccessCookieOptions(req));
    res.cookie(REFRESH_COOKIE_NAME, nextRefresh.token, getRefreshCookieOptions(req));
    primeUserAuthCache(user);

    return res.status(200).json({
      message: 'Session refreshed',
      user: sanitizeUserForClient(user),
      csrfToken: generateCsrfToken(user.id)
    });
  } catch (err) {
    console.error('[authController] Refresh error:', err.message);
    clearSessionCookies(req, res);
    return res.status(500).json({ error: 'Failed to refresh session' });
  }
}

// ======================================================
// POST /api/v1/auth/logout
// Revokes refresh token family and clears HttpOnly cookies
// ======================================================
async function logout(req, res) {
  applyNoStoreHeaders(res);
  try {
    const rawRefresh = req.cookies ? req.cookies[REFRESH_COOKIE_NAME] : null;
    if (rawRefresh && typeof rawRefresh === 'string' && isFirestoreActive()) {
      try {
        const decoded = verifyRefreshToken(rawRefresh.trim());
        await revokeRefreshTokenRecord(decoded.jti, 'logout');
        await revokeRefreshTokenFamily(decoded.familyId, 'logout');
        invalidateUserAuthCache(decoded.userId);
      } catch {
        // Ignore expired/malformed refresh cookie during logout; still clear cookies
      }
    }

    if (req.user?.id) {
      invalidateUserAuthCache(req.user.id);
      if (req.body?.revokeAll === true && isFirestoreActive()) {
        await revokeAllUserRefreshTokens(req.user.id, 'logout_all');
      }
    }

    clearSessionCookies(req, res);
    return res.status(200).json({ message: 'Logged out successfully' });
  } catch (err) {
    console.error('[authController] Logout error:', err.message);
    clearSessionCookies(req, res);
    return res.status(500).json({ error: 'Failed to process logout' });
  }
}

// ======================================================
// GET /api/v1/auth/me
// ======================================================
function me(req, res) {
  applyNoStoreHeaders(res);
  console.info(JSON.stringify({
    event: 'auth_me_diag',
    correlationId: req.correlationId || null,
    userId: req.user?.id || null,
    role: req.user?.role || null,
    authSource: req.authSource || null
  }));
  return res.status(200).json({
    user: req.user,
    csrfToken: generateCsrfToken(req.user.id)
  });
}

// ======================================================
// PUT/POST /api/v1/auth/profile
// Updates allowed non-privilege metadata fields
// ======================================================
async function updateProfile(req, res) {
  applyNoStoreHeaders(res);
  try {
    const userId = req.user.id;
    const { full_name, name, phone_region, mobile_no } = req.body || {};
    const updates = {};

    if (typeof full_name === 'string' && full_name.trim()) {
      updates.full_name = full_name.trim();
      updates.name = full_name.trim();
    } else if (typeof name === 'string' && name.trim()) {
      updates.name = name.trim();
      updates.full_name = name.trim();
    }

    if (typeof phone_region === 'string' && phone_region.trim()) {
      updates.phone_region = phone_region.trim().toUpperCase().slice(0, 2);
    }

    if (typeof mobile_no === 'string' && mobile_no.trim()) {
      updates.mobile_no = mobile_no.trim();
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No valid profile fields provided to update' });
    }

    if (isFirestoreActive()) {
      await updateUserFields(userId, updates);
    } else {
      const pool = getPool();
      const setClauses = [];
      const params = [];
      for (const [k, v] of Object.entries(updates)) {
        setClauses.push(`${k} = ?`);
        params.push(v);
      }
      params.push(userId);
      await pool.query(`UPDATE users SET ${setClauses.join(', ')} WHERE id = ?`, params);
    }

    invalidateUserAuthCache(userId);
    const updatedUser = await fetchUserByIdActiveEngine(userId);
    return res.status(200).json({
      message: 'Profile updated successfully',
      user: sanitizeUserForClient(updatedUser || { ...req.user, ...updates })
    });
  } catch (err) {
    console.error('[authController] Profile update error:', err.message);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
}

// ======================================================
// PUT/POST /api/v1/auth/change-credentials & /change-password
// Verifies current password via bcrypt before updating password hash
// ======================================================
async function changeCredentials(req, res) {
  applyNoStoreHeaders(res);
  try {
    const userId = req.user.id;
    const { currentPassword, newPassword, full_name, phone_region, mobile_no } = req.body || {};

    const user = await fetchUserByIdActiveEngine(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    let passwordUpdated = false;
    if (typeof newPassword === 'string' && newPassword.trim()) {
      const trimmedNew = newPassword.trim();
      if (trimmedNew.length < 8) {
        return res.status(400).json({ error: 'New password must be at least 8 characters long' });
      }
      const existingHash = selectValidBcryptHash(user);
      if (existingHash) {
        if (!currentPassword || !(await bcrypt.compare(String(currentPassword), existingHash))) {
          return res.status(401).json({ error: 'Current password is incorrect' });
        }
      }
      const nextHash = await bcrypt.hash(trimmedNew, 10);
      if (isFirestoreActive()) {
        await updateUserPasswordHash(userId, nextHash);
        await revokeAllUserRefreshTokens(userId, 'password_changed');
      } else {
        const pool = getPool();
        await pool.query('UPDATE users SET password = ?, password_hash = ? WHERE id = ?', [nextHash, nextHash, userId]);
      }
      passwordUpdated = true;
    }

    const updates = {};
    if (typeof full_name === 'string' && full_name.trim()) {
      updates.full_name = full_name.trim();
      updates.name = full_name.trim();
    }
    if (typeof phone_region === 'string' && phone_region.trim()) {
      updates.phone_region = phone_region.trim().toUpperCase().slice(0, 2);
    }
    if (typeof mobile_no === 'string' && mobile_no.trim()) {
      updates.mobile_no = mobile_no.trim();
    }
    if (Object.keys(updates).length > 0) {
      if (isFirestoreActive()) {
        await updateUserFields(userId, updates);
      } else {
        const pool = getPool();
        const setClauses = [];
        const params = [];
        for (const [k, v] of Object.entries(updates)) {
          setClauses.push(`${k} = ?`);
          params.push(v);
        }
        params.push(userId);
        await pool.query(`UPDATE users SET ${setClauses.join(', ')} WHERE id = ?`, params);
      }
    }

    if (!passwordUpdated && Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No valid credential or profile updates provided' });
    }

    invalidateUserAuthCache(userId);
    const refreshedUser = await fetchUserByIdActiveEngine(userId);

    if (passwordUpdated) {
      const sessionPayload = await issueAuthSession(req, res, refreshedUser);
      return res.status(200).json({
        message: 'Credentials updated successfully',
        ...sessionPayload
      });
    }

    return res.status(200).json({
      message: 'Credentials updated successfully',
      user: sanitizeUserForClient(refreshedUser)
    });
  } catch (err) {
    console.error('[authController] Change credentials error:', err.message);
    return res.status(500).json({ error: 'Failed to update credentials' });
  }
}

// ======================================================
// FORGOT PASSWORD WORKFLOW (BREVO SINGLE-USE OTP)
// ======================================================
async function forgotPassword(req, res) {
  applyNoStoreHeaders(res);
  try {
    const trimmedEmail = String(req.body?.email || '').trim().toLowerCase();
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    let user = null;
    if (isFirestoreActive()) {
      user = await getUserByEmail(trimmedEmail);
    } else {
      const pool = getPool();
      const [rows] = await pool.query('SELECT * FROM users WHERE email = ? LIMIT 1', [trimmedEmail]);
      user = rows && rows.length > 0 ? rows[0] : null;
    }

    if (user && !isUserAccountDisabled(user)) {
      const otp = crypto.randomInt(100000, 999999).toString();
      const otpHash = hashToken(otp);
      const expiresAt = new Date(Date.now() + 2 * 60 * 1000).toISOString();

      if (isFirestoreActive()) {
        await createPasswordReset({
          user_id: user.id,
          email: trimmedEmail,
          otp: otpHash,
          expires_at: expiresAt
        });
      } else {
        const pool = getPool();
        await pool.query('UPDATE password_resets SET used = 1 WHERE email = ? AND used = 0', [trimmedEmail]);
        await pool.query(
          'INSERT INTO password_resets (user_id, email, otp, expires_at) VALUES (?, ?, ?, ?)',
          [user.id, trimmedEmail, otpHash, new Date(expiresAt)]
        );
      }

      const emailHtml = brevo.buildOtpEmailTemplate(otp, user.username || user.full_name || '');
      await brevo.sendBrevoEmail({
        to: trimmedEmail,
        name: user.username || user.full_name || trimmedEmail,
        subject: `Your Dossier Password Reset OTP: ${otp}`,
        htmlContent: emailHtml
      });
    }

    return res.status(200).json({
      success: true,
      message: 'If an active account exists for this email, a 6-digit verification code has been sent.'
    });
  } catch (err) {
    console.error('[authController] Forgot password error:', err.message);
    return res.status(500).json({ error: 'Unable to process password reset request at this time.' });
  }
}

async function verifyOtp(req, res) {
  applyNoStoreHeaders(res);
  try {
    const trimmedEmail = String(req.body?.email || '').trim().toLowerCase();
    const trimmedOtp = String(req.body?.otp || '').trim();
    if (!trimmedEmail || !trimmedOtp) {
      return res.status(400).json({ error: 'Email and OTP code are required.' });
    }

    const otpHash = hashToken(trimmedOtp);
    let record = null;
    if (isFirestoreActive()) {
      record = await getLatestPasswordReset(trimmedEmail, otpHash);
    } else {
      const pool = getPool();
      const [rows] = await pool.query(
        'SELECT * FROM password_resets WHERE email = ? AND otp = ? ORDER BY id DESC LIMIT 1',
        [trimmedEmail, otpHash]
      );
      record = rows && rows.length > 0 ? rows[0] : null;
    }

    if (!record || record.used === true || record.used === 1 || new Date(record.expires_at).getTime() <= Date.now()) {
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }

    return res.status(200).json({
      success: true,
      message: 'OTP verified successfully.'
    });
  } catch (err) {
    console.error('[authController] Verify OTP error:', err.message);
    return res.status(500).json({ error: 'Server error verifying OTP.' });
  }
}

async function resetPassword(req, res) {
  applyNoStoreHeaders(res);
  try {
    const trimmedEmail = String(req.body?.email || '').trim().toLowerCase();
    const trimmedOtp = String(req.body?.otp || '').trim();
    const newPassword = String(req.body?.newPassword || '');

    if (!trimmedEmail || !trimmedOtp || !newPassword) {
      return res.status(400).json({ error: 'Email, OTP code, and new password are required.' });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }

    const otpHash = hashToken(trimmedOtp);
    let record = null;
    if (isFirestoreActive()) {
      record = await getLatestPasswordReset(trimmedEmail, otpHash);
    } else {
      const pool = getPool();
      const [rows] = await pool.query(
        'SELECT * FROM password_resets WHERE email = ? AND otp = ? ORDER BY id DESC LIMIT 1',
        [trimmedEmail, otpHash]
      );
      record = rows && rows.length > 0 ? rows[0] : null;
    }

    if (!record || record.used === true || record.used === 1 || new Date(record.expires_at).getTime() <= Date.now()) {
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }

    const nextHash = await bcrypt.hash(newPassword, 10);
    if (isFirestoreActive()) {
      await updateUserPasswordHash(record.user_id, nextHash);
      await markPasswordResetUsed(record.id);
      await revokeAllUserRefreshTokens(record.user_id, 'password_reset');
    } else {
      const pool = getPool();
      await pool.query('UPDATE users SET password = ?, password_hash = ? WHERE id = ?', [nextHash, nextHash, record.user_id]);
      await pool.query('UPDATE password_resets SET used = 1 WHERE id = ?', [record.id]);
    }
    invalidateUserAuthCache(record.user_id);

    return res.status(200).json({
      success: true,
      message: 'Password reset successfully. You can now sign in with your new password.'
    });
  } catch (err) {
    console.error('[authController] Reset password error:', err.message);
    return res.status(500).json({ error: 'Failed to reset password.' });
  }
}

module.exports = {
  login,
  register,
  refresh,
  logout,
  me,
  updateProfile,
  changeCredentials,
  forgotPassword,
  verifyOtp,
  resetPassword
};
