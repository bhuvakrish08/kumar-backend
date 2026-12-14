/**
 * Preserved JWT Session Authentication Routes
 *
 * Supports:
 * - Login (username or email + bcrypt)
 * - Registration (10+ char password, bcrypt hash)
 * - Logout, /me, Change Password
 * - Forgot Password + 6-digit Brevo OTP verification & reset
 * - Works cleanly with both Cloud Firestore and MySQL
 */

const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const { getPool } = require('../db');
const { isFirestoreActive } = require('../src/services/dbEngine');
const {
  getUserByUsernameOrEmail,
  getUserByEmail,
  createUser,
  updateUserFields,
  createPasswordReset,
  getLatestPasswordReset,
  markPasswordResetUsed
} = require('../src/services/firestore/firestoreService');
const {
  COOKIE_NAME,
  getSecret,
  requireAuth,
  primeUserAuthCache,
  invalidateUserAuthCache
} = require('../middleware/authMiddleware');
const { sendBrevoEmail, buildOtpEmailTemplate } = require('../lib/brevo');

async function ensureUserColumnsExist(pool) {
  const columnsToAdd = [
    { col: 'username', spec: 'VARCHAR(255) DEFAULT NULL' },
    { col: 'email', spec: 'VARCHAR(255) DEFAULT NULL' },
    { col: 'mobile_no', spec: 'VARCHAR(50) DEFAULT NULL' },
    { col: 'full_name', spec: 'VARCHAR(255) DEFAULT NULL' },
    { col: 'name', spec: 'VARCHAR(255) DEFAULT NULL' },
    { col: 'password', spec: 'VARCHAR(255) DEFAULT NULL' },
    { col: 'password_hash', spec: 'VARCHAR(255) DEFAULT NULL' },
    { col: 'phone_region', spec: 'VARCHAR(2) DEFAULT NULL' }
  ];

  for (const { col, spec } of columnsToAdd) {
    try {
      const [rows] = await pool.query(`SHOW COLUMNS FROM users LIKE '${col}'`);
      if (!rows || rows.length === 0) {
        await pool.query(`ALTER TABLE users ADD COLUMN ${col} ${spec}`);
      }
    } catch {
      // Ignore if column check fails
    }
  }
}

function isRequestSecure(req) {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (proto && (proto === 'https' || proto.startsWith('https'))) return true;
  if (req.headers['x-forwarded-ssl'] === 'on') return true;
  if (req.headers['front-end-https'] === 'on') return true;
  if (req.headers['x-url-scheme'] === 'https') return true;
  const host = req.headers.host || '';
  if (process.env.NODE_ENV === 'production' && !host.includes('localhost') && !host.includes('127.0.0.1')) {
    return true;
  }
  return false;
}

function getSessionCookieOptions(req) {
  const isHttps = isRequestSecure(req);
  return {
    httpOnly: true,
    secure: isHttps,
    sameSite: isHttps ? 'none' : 'lax',
    path: '/',
    maxAge: 14 * 24 * 60 * 60 * 1000
  };
}

function applyNoStoreHeaders(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
}

function issueSessionCookie(res, req, tokenPayload) {
  const token = jwt.sign(tokenPayload, getSecret(), { expiresIn: '14d' });
  applyNoStoreHeaders(res);
  res.cookie(COOKIE_NAME, token, getSessionCookieOptions(req));
}

function getClearCookieOptions(req) {
  const opts = getSessionCookieOptions(req);
  delete opts.maxAge;
  return opts;
}

// ======================================================
// POST /api/v1/auth/register
// ======================================================
router.post('/register', async (req, res) => {
  try {
    const { username, name, email, mobile, mobile_no, password } = req.body;
    const rawMobile = mobile_no || mobile || '';

    const trimmedUsername = (username || '').trim();
    const trimmedEmail = (email || '').trim().toLowerCase();
    const trimmedMobile = rawMobile.trim();
    const trimmedName = (name || trimmedUsername || trimmedEmail).trim();

    if (!trimmedUsername) return res.status(400).json({ error: 'Username is required' });
    if (!trimmedEmail) return res.status(400).json({ error: 'Email address is required' });
    if (!trimmedMobile) return res.status(400).json({ error: 'Mobile number is required' });
    if (!password || password.trim().length < 10) {
      return res.status(400).json({ error: 'Password must be at least 10 characters long' });
    }

    const passwordHash = await bcrypt.hash(password.trim(), 10);
    let userId;

    if (isFirestoreActive()) {
      const created = await createUser({
        username: trimmedUsername,
        name: trimmedName,
        full_name: trimmedName,
        email: trimmedEmail,
        mobile_no: trimmedMobile,
        password_hash: passwordHash
      });
      userId = created.id;
    } else {
      const pool = getPool();
      await ensureUserColumnsExist(pool);

      const [existing] = await pool.query(
        'SELECT id, username, email FROM users WHERE username = ? OR email = ? LIMIT 1',
        [trimmedUsername, trimmedEmail]
      );

      if (existing && existing.length > 0) {
        if (existing[0].username === trimmedUsername) {
          return res.status(400).json({ error: 'A user with this username already exists' });
        }
        return res.status(400).json({ error: 'A user with this email address already exists' });
      }

      const [insertRes] = await pool.query(
        `INSERT INTO users (username, name, full_name, email, mobile_no, password, password_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [trimmedUsername, trimmedName, trimmedName, trimmedEmail, trimmedMobile, passwordHash, passwordHash]
      );
      userId = insertRes.insertId;
    }

    const tokenPayload = {
      id: userId,
      username: trimmedUsername,
      full_name: trimmedName,
      email: trimmedEmail,
      role: 'owner'
    };

    issueSessionCookie(res, req, tokenPayload);
    primeUserAuthCache({ ...tokenPayload, is_demo_account: false });

    return res.status(201).json({
      message: 'Registered and logged in successfully',
      user: tokenPayload
    });
  } catch (err) {
    console.error('Registration error:', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Server error during registration' });
  }
});

// ======================================================
// POST /api/v1/auth/login
// ======================================================
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({ error: 'Username/Email and password are required' });
    }

    const trimmedUsername = username.trim();
    let user = null;

    if (isFirestoreActive()) {
      user = await getUserByUsernameOrEmail(trimmedUsername);
    } else {
      const pool = getPool();
      await ensureUserColumnsExist(pool);
      const [rows] = await pool.query(
        'SELECT * FROM users WHERE username = ? OR email = ? LIMIT 1',
        [trimmedUsername, trimmedUsername.toLowerCase()]
      );
      if (rows && rows.length > 0) user = rows[0];
    }

    if (!user) {
      return res.status(401).json({ error: 'Incorrect username or password' });
    }

    const storedPassword = user.password || user.password_hash;
    if (!storedPassword) {
      return res.status(401).json({ error: 'Incorrect username or password' });
    }

    const passwordMatched = await bcrypt.compare(password, storedPassword);
    if (!passwordMatched) {
      return res.status(401).json({ error: 'Incorrect username or password' });
    }

    const tokenPayload = {
      id: user.id,
      username: user.username,
      full_name: user.full_name || null,
      role: user.role || (user.is_demo_account ? 'demo' : 'owner')
    };

    issueSessionCookie(res, req, tokenPayload);
    primeUserAuthCache(user);

    return res.status(200).json({
      message: 'Logged in successfully',
      user: tokenPayload
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Server error during authentication' });
  }
});

// ======================================================
// POST /api/v1/auth/logout
// ======================================================
router.post('/logout', (req, res) => {
  try {
    applyNoStoreHeaders(res);
    res.clearCookie(COOKIE_NAME, getClearCookieOptions(req));
    return res.status(200).json({ message: 'Logged out successfully' });
  } catch {
    return res.status(500).json({ error: 'Failed to logout' });
  }
});

// ======================================================
// GET /api/v1/auth/me
// ======================================================
router.get('/me', requireAuth, (req, res) => {
  return res.status(200).json({ user: req.user });
});

// ======================================================
// Change Password Handler
// ======================================================
async function handleChangePassword(req, res) {
  try {
    const { newPassword } = req.body;
    if (!newPassword || newPassword.trim() === '') {
      return res.status(400).json({ error: 'Please enter a new password' });
    }

    const trimmedPassword = newPassword.trim();
    if (trimmedPassword.length < 10) {
      return res.status(400).json({ error: 'Password must be at least 10 characters long' });
    }

    const userId = req.user.id;
    const username = req.user.username;
    if (!userId && !username) {
      return res.status(401).json({ error: 'Invalid authenticated user' });
    }

    const passwordHash = await bcrypt.hash(trimmedPassword, 10);

    if (isFirestoreActive()) {
      await updateUserFields(userId, { password: passwordHash, password_hash: passwordHash });
    } else {
      const pool = getPool();
      let updated = false;
      try {
        const [res1] = await pool.query(
          'UPDATE users SET password = ? WHERE id = ? OR username = ?',
          [passwordHash, userId, username]
        );
        if (res1 && res1.affectedRows > 0) updated = true;
      } catch {
        // Ignore if column missing
      }

      if (!updated) {
        try {
          await pool.query(
            'UPDATE users SET password_hash = ? WHERE id = ? OR username = ?',
            [passwordHash, userId, username]
          );
        } catch {
          // Ignore
        }
      }
      invalidateUserAuthCache(userId);
    }

    if (isFirestoreActive()) {
      invalidateUserAuthCache(userId);
    }

    const tokenPayload = {
      id: userId,
      username,
      full_name: req.user.full_name || null,
      role: req.user.role || 'owner'
    };

    issueSessionCookie(res, req, tokenPayload);
    primeUserAuthCache(req.user);

    return res.status(200).json({
      message: 'Password updated successfully!',
      user: tokenPayload
    });
  } catch (err) {
    console.error('Change password error:', err);
    return res.status(500).json({ error: 'Failed to update password' });
  }
}

router.put('/change-credentials', requireAuth, handleChangePassword);
router.post('/change-credentials', requireAuth, handleChangePassword);
router.put('/change-password', requireAuth, handleChangePassword);
router.post('/change-password', requireAuth, handleChangePassword);

// ======================================================
// FORGOT PASSWORD WORKFLOW (BREVO OTP)
// ======================================================
router.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    const trimmedEmail = (email || '').trim().toLowerCase();

    if (!trimmedEmail) {
      return res.status(400).json({ error: 'Please provide your registered email address.' });
    }

    let user = null;
    const otp = crypto.randomInt(100000, 999999).toString();
    const expiresAt = new Date(Date.now() + 2 * 60 * 1000);

    if (isFirestoreActive()) {
      user = await getUserByEmail(trimmedEmail);
      if (!user) {
        return res.status(404).json({ error: 'No account registered with this email address.' });
      }
      await createPasswordReset({ user_id: user.id, email: trimmedEmail, otp, expires_at: expiresAt });
    } else {
      const pool = getPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS password_resets (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id INT NOT NULL,
          email VARCHAR(255) NOT NULL,
          otp VARCHAR(10) NOT NULL,
          expires_at DATETIME NOT NULL,
          used TINYINT(1) DEFAULT 0,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_email_otp (email, otp),
          INDEX idx_expires (expires_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      const [users] = await pool.query(
        'SELECT id, username, email FROM users WHERE LOWER(email) = ? LIMIT 1',
        [trimmedEmail]
      );

      if (!users || users.length === 0) {
        return res.status(404).json({ error: 'No account registered with this email address.' });
      }

      user = users[0];
      await pool.query('UPDATE password_resets SET used = 1 WHERE email = ? AND used = 0', [trimmedEmail]);
      await pool.query(
        'INSERT INTO password_resets (user_id, email, otp, expires_at) VALUES (?, ?, ?, ?)',
        [user.id, trimmedEmail, otp, expiresAt]
      );
    }

    try {
      const emailHtml = buildOtpEmailTemplate(otp, user.username);
      await sendBrevoEmail({
        to: trimmedEmail,
        name: user.username,
        subject: `Your Dossier Password Reset OTP: ${otp}`,
        htmlContent: emailHtml
      });
    } catch (mailErr) {
      console.error('Brevo sending failure:', mailErr);
      return res.status(500).json({
        error: mailErr.message || 'Failed to dispatch OTP email. Please verify Brevo configuration.'
      });
    }

    return res.status(200).json({
      success: true,
      message: `A 6-digit OTP has been sent to ${trimmedEmail}. It will expire in 2 minutes.`,
      email: trimmedEmail
    });
  } catch (err) {
    console.error('Forgot password error:', err);
    return res.status(500).json({ error: 'Server error processing password reset request.' });
  }
});

router.post('/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body;
    const trimmedEmail = (email || '').trim().toLowerCase();
    const trimmedOtp = (otp || '').toString().trim();

    if (!trimmedEmail || !trimmedOtp) {
      return res.status(400).json({ error: 'Email and OTP are both required.' });
    }

    let resetRecord = null;
    if (isFirestoreActive()) {
      resetRecord = await getLatestPasswordReset(trimmedEmail, trimmedOtp);
    } else {
      const pool = getPool();
      const [rows] = await pool.query(
        `SELECT id, user_id, expires_at, used
         FROM password_resets
         WHERE email = ? AND otp = ?
         ORDER BY id DESC LIMIT 1`,
        [trimmedEmail, trimmedOtp]
      );
      if (rows && rows.length > 0) resetRecord = rows[0];
    }

    if (!resetRecord) {
      return res.status(400).json({ error: 'Invalid verification code. Please check and try again.' });
    }
    if (resetRecord.used) {
      return res.status(400).json({ error: 'This verification code has already been used.' });
    }
    if (new Date() > new Date(resetRecord.expires_at)) {
      return res.status(400).json({ error: 'This verification code has expired. Please request a new one.' });
    }

    return res.status(200).json({ success: true, message: 'OTP verified successfully.' });
  } catch (err) {
    console.error('Verify OTP error:', err);
    return res.status(500).json({ error: 'Server error verifying OTP.' });
  }
});

router.post('/reset-password', async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body;
    const trimmedEmail = (email || '').trim().toLowerCase();
    const trimmedOtp = (otp || '').toString().trim();
    const trimmedPassword = (newPassword || '').trim();

    if (!trimmedEmail || !trimmedOtp) {
      return res.status(400).json({ error: 'Email and OTP code are required.' });
    }
    if (!trimmedPassword || trimmedPassword.length < 10) {
      return res.status(400).json({ error: 'Password must be at least 10 characters long.' });
    }

    let resetRecord = null;
    if (isFirestoreActive()) {
      resetRecord = await getLatestPasswordReset(trimmedEmail, trimmedOtp);
    } else {
      const pool = getPool();
      const [rows] = await pool.query(
        `SELECT id, user_id, expires_at, used
         FROM password_resets
         WHERE email = ? AND otp = ?
         ORDER BY id DESC LIMIT 1`,
        [trimmedEmail, trimmedOtp]
      );
      if (rows && rows.length > 0) resetRecord = rows[0];
    }

    if (!resetRecord) {
      return res.status(400).json({ error: 'Invalid verification code.' });
    }
    if (resetRecord.used) {
      return res.status(400).json({ error: 'This verification code has already been used.' });
    }
    if (new Date() > new Date(resetRecord.expires_at)) {
      return res.status(400).json({ error: 'This verification code has expired. Please request a new one.' });
    }

    const passwordHash = await bcrypt.hash(trimmedPassword, 10);

    if (isFirestoreActive()) {
      await updateUserFields(resetRecord.user_id, { password: passwordHash, password_hash: passwordHash });
      await markPasswordResetUsed(resetRecord.id);
    } else {
      const pool = getPool();
      await pool.query(
        'UPDATE users SET password = ?, password_hash = ? WHERE id = ?',
        [passwordHash, passwordHash, resetRecord.user_id]
      );
      await pool.query('UPDATE password_resets SET used = 1 WHERE id = ?', [resetRecord.id]);
      invalidateUserAuthCache(resetRecord.user_id);
    }

    return res.status(200).json({
      success: true,
      message: 'Password reset successfully! You can now log in with your new password.'
    });
  } catch (err) {
    console.error('Reset password error:', err);
    return res.status(500).json({ error: 'Failed to reset password.' });
  }
});

module.exports = router;
