/**
 * Firebase Authentication Profile & Session Lifecycle Routes
 *
 * Authentication itself (email/password login, signup, password change, password reset)
 * is handled by Firebase Authentication on the client. These endpoints verify Firebase
 * ID tokens via Firebase Admin SDK and manage trusted Firestore user profiles/roles.
 */

const express = require('express');
const router = express.Router();

const { getFirebaseAuth } = require('../config/firebase');
const { getPool } = require('../db');
const { isFirestoreActive } = require('../src/services/dbEngine');
const {
  getUserByFirebaseUid,
  createUser,
  updateUserFields
} = require('../src/services/firestore/firestoreService');
const {
  verifyFirebaseToken,
  verifyFirebaseTokenOnly,
  buildTrustedReqUser,
  primeUserAuthCache,
  invalidateUserAuthCache
} = require('../middleware/verifyFirebaseToken');

function applyNoStoreHeaders(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
}

// ======================================================
// GET /api/v1/auth/me
// Returns verified user profile, roles, and permissions
// ======================================================
router.get('/me', verifyFirebaseToken, (req, res) => {
  applyNoStoreHeaders(res);
  return res.status(200).json({ user: req.user });
});

// ======================================================
// POST /api/v1/auth/register
// Creates or retrieves Firestore profile for an authenticated Firebase Auth user
// ======================================================
router.post('/register', verifyFirebaseTokenOnly, async (req, res) => {
  applyNoStoreHeaders(res);
  try {
    const firebaseUid = req.firebaseToken.uid;
    const verifiedEmail = req.firebaseToken.email
      ? String(req.firebaseToken.email).trim().toLowerCase()
      : null;

    if (!verifiedEmail) {
      return res.status(400).json({ error: 'Verified email address is required from Firebase Authentication' });
    }

    const { username, name, full_name, mobile, mobile_no, phone_region } = req.body || {};
    const trimmedUsername = (username || verifiedEmail.split('@')[0] || '').trim();
    const trimmedMobile = (mobile_no || mobile || '').trim();
    const trimmedName = (full_name || name || trimmedUsername || verifiedEmail).trim();
    const cleanRegion = phone_region ? String(phone_region).trim().toUpperCase().slice(0, 2) : null;

    if (!trimmedUsername) {
      return res.status(400).json({ error: 'Username is required' });
    }

    if (isFirestoreActive()) {
      const existing = await getUserByFirebaseUid(firebaseUid);
      if (existing) {
        const trustedExisting = buildTrustedReqUser(req.firebaseToken, existing);
        primeUserAuthCache(existing);
        return res.status(200).json({
          message: 'Profile already synchronized',
          user: trustedExisting
        });
      }

      const created = await createUser({
        username: trimmedUsername,
        name: trimmedName,
        full_name: trimmedName,
        email: verifiedEmail,
        mobile_no: trimmedMobile || null,
        password_hash: null,
        firebase_uid: firebaseUid,
        phone_region: cleanRegion
      });

      primeUserAuthCache(created);
      return res.status(201).json({
        message: 'Registered and synchronized profile successfully',
        user: buildTrustedReqUser(req.firebaseToken, created)
      });
    }

    // Legacy MySQL fallback without storing passwords
    const pool = getPool();
    const [existingRows] = await pool.query('SELECT * FROM users WHERE firebase_uid = ? LIMIT 1', [firebaseUid]);
    if (existingRows && existingRows.length > 0) {
      return res.status(200).json({
        message: 'Profile already synchronized',
        user: buildTrustedReqUser(req.firebaseToken, existingRows[0])
      });
    }

    const [dupRows] = await pool.query(
      'SELECT id FROM users WHERE username = ? OR email = ? LIMIT 1',
      [trimmedUsername, verifiedEmail]
    );
    if (dupRows && dupRows.length > 0) {
      return res.status(400).json({ error: 'A user with this username or email already exists' });
    }

    const [insertRes] = await pool.query(
      `INSERT INTO users (username, name, full_name, email, mobile_no, firebase_uid, phone_region)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [trimmedUsername, trimmedName, trimmedName, verifiedEmail, trimmedMobile || null, firebaseUid, cleanRegion]
    );

    const createdProfile = {
      id: insertRes.insertId,
      username: trimmedUsername,
      name: trimmedName,
      full_name: trimmedName,
      email: verifiedEmail,
      firebase_uid: firebaseUid,
      phone_region: cleanRegion,
      role: 'owner',
      isActive: true
    };
    primeUserAuthCache(createdProfile);
    return res.status(201).json({
      message: 'Registered and synchronized profile successfully',
      user: buildTrustedReqUser(req.firebaseToken, createdProfile)
    });
  } catch (err) {
    console.error('[authRoutes] Registration error:', err.message);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Server error during registration' });
  }
});

// ======================================================
// PUT/POST /api/v1/auth/profile (& legacy /change-credentials path)
// Updates allowed profile metadata only (never roles, permissions, or passwords)
// ======================================================
async function handleProfileUpdate(req, res) {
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

    invalidateUserAuthCache(req.user.uid);
    return res.status(200).json({
      message: 'Profile updated successfully',
      user: { ...req.user, ...updates }
    });
  } catch (err) {
    console.error('[authRoutes] Profile update error:', err.message);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
}

router.put('/profile', verifyFirebaseToken, handleProfileUpdate);
router.post('/profile', verifyFirebaseToken, handleProfileUpdate);
router.put('/change-credentials', verifyFirebaseToken, handleProfileUpdate);

// ======================================================
// POST /api/v1/auth/logout
// Clears server cache and optionally revokes Firebase refresh tokens
// ======================================================
router.post('/logout', verifyFirebaseToken, async (req, res) => {
  applyNoStoreHeaders(res);
  try {
    const uid = req.user.uid;
    invalidateUserAuthCache(uid);

    let tokensRevoked = false;
    if (req.body?.revokeSessions === true) {
      await getFirebaseAuth().revokeRefreshTokens(uid);
      tokensRevoked = true;
    }

    return res.status(200).json({
      message: tokensRevoked
        ? 'Logged out and Firebase refresh tokens revoked'
        : 'Server auth cache cleared. Complete client signOut via Firebase Auth.',
      tokensRevoked
    });
  } catch (err) {
    console.error('[authRoutes] Logout error:', err.message);
    return res.status(500).json({ error: 'Failed to process logout' });
  }
});

module.exports = router;
