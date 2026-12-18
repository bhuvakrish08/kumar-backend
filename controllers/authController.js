/**
 * Firebase Authentication Profile & Session Controller
 *
 * Authentication (sign-in, signup, token refresh, sign-out, password reset,
 * password update) is handled by Firebase Authentication Client SDK.
 * This controller verifies Firebase Admin-decoded identities (`req.auth` / `req.firebaseToken`),
 * manages trusted Firestore user profiles/roles, and enforces server-side RBAC.
 */

const { getPool } = require('../db');
const { isFirestoreActive } = require('../src/services/dbEngine');
const {
  getUserByFirebaseUid,
  createUser,
  updateUserFields
} = require('../src/services/firestore/firestoreService');
const {
  buildTrustedReqUser,
  isUserAccountDisabled,
  setNoStoreHeaders,
  primeUserAuthCache,
  invalidateUserAuthCache
} = require('../middleware/verifyFirebaseToken');

function sanitizeUserResponse(userDoc, firebaseToken = null) {
  if (firebaseToken) {
    return buildTrustedReqUser(firebaseToken, userDoc);
  }
  const disabled = isUserAccountDisabled(userDoc);
  return {
    uid: userDoc.firebase_uid || null,
    id: userDoc.id,
    email: userDoc.email || null,
    username: userDoc.username || null,
    name: userDoc.full_name || userDoc.name || userDoc.username || null,
    full_name: userDoc.full_name || userDoc.name || null,
    role: userDoc.role || (userDoc.is_demo_account ? 'demo' : 'owner'),
    permissions: Array.isArray(userDoc.permissions) ? userDoc.permissions : [],
    status: userDoc.status || (disabled ? 'inactive' : 'active'),
    isActive: !disabled,
    is_demo_account: Boolean(userDoc.is_demo_account),
    phone_region: userDoc.phone_region || null
  };
}

// ======================================================
// GET /api/v1/auth/me
// Returns verified trusted Firestore profile, roles, and permissions
// ======================================================
function me(req, res) {
  setNoStoreHeaders(res);
  return res.status(200).json({ user: req.user });
}

// ======================================================
// POST /api/v1/auth/register
// Creates or retrieves Firestore profile for an authenticated Firebase Auth user.
// Never trusts client-provided role, permissions, id, or is_demo_account.
// ======================================================
async function register(req, res) {
  setNoStoreHeaders(res);
  try {
    const firebaseUid = req.auth?.uid || req.firebaseToken?.uid;
    const rawEmail = req.auth?.email || req.firebaseToken?.email;
    const verifiedEmail = rawEmail ? String(rawEmail).trim().toLowerCase() : null;

    if (!firebaseUid || !verifiedEmail) {
      return res.status(400).json({
        error: 'Verified Firebase UID and email address are required for registration'
      });
    }

    const { username, name, full_name, mobile, mobile_no, phone_region, timezone } = req.body || {};
    const emailPrefix = (verifiedEmail.split('@')[0] || 'user').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24);
    const trimmedName = (full_name || name || username || emailPrefix).trim();
    const trimmedUsername = (username || `${emailPrefix}_${firebaseUid.slice(0, 6)}`).trim();
    const trimmedMobile = (mobile_no || mobile || '').trim();
    const cleanRegion = phone_region ? String(phone_region).trim().toUpperCase().slice(0, 2) : null;
    const cleanTimezone = typeof timezone === 'string' && timezone.trim() ? timezone.trim().slice(0, 64) : 'UTC';

    if (!trimmedUsername) {
      return res.status(400).json({ error: 'Username is required' });
    }

    if (isFirestoreActive()) {
      const existing = await getUserByFirebaseUid(firebaseUid);
      if (existing) {
        if (isUserAccountDisabled(existing)) {
          return res.status(403).json({ error: 'Forbidden: Account is disabled or inactive' });
        }
        primeUserAuthCache(existing);
        return res.status(200).json({
          message: 'Profile already synchronized',
          user: buildTrustedReqUser(req.firebaseToken || req.auth, existing)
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
        phone_region: cleanRegion,
        timezone: cleanTimezone,
        is_demo_account: false
      });

      primeUserAuthCache(created);
      return res.status(201).json({
        message: 'Registered and synchronized profile successfully',
        user: buildTrustedReqUser(req.firebaseToken || req.auth, created)
      });
    }

    // Legacy MySQL fallback without password storage
    const pool = getPool();
    const [existingRows] = await pool.query('SELECT * FROM users WHERE firebase_uid = ? LIMIT 1', [firebaseUid]);
    if (existingRows && existingRows.length > 0) {
      if (isUserAccountDisabled(existingRows[0])) {
        return res.status(403).json({ error: 'Forbidden: Account is disabled or inactive' });
      }
      primeUserAuthCache(existingRows[0]);
      return res.status(200).json({
        message: 'Profile already synchronized',
        user: buildTrustedReqUser(req.firebaseToken || req.auth, existingRows[0])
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
      permissions: [],
      status: 'active',
      isActive: true
    };
    primeUserAuthCache(createdProfile);
    return res.status(201).json({
      message: 'Registered and synchronized profile successfully',
      user: buildTrustedReqUser(req.firebaseToken || req.auth, createdProfile)
    });
  } catch (err) {
    console.error('[authController] Registration error:', err.message);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Server error during registration' });
  }
}

function extractAllowedProfileUpdates(body = {}) {
  const { full_name, name, phone_region, mobile_no, timezone, username } = body || {};
  const updates = {};

  if (typeof full_name === 'string' && full_name.trim()) {
    updates.full_name = full_name.trim();
    updates.name = full_name.trim();
  } else if (typeof name === 'string' && name.trim()) {
    updates.name = name.trim();
    updates.full_name = name.trim();
  }

  if (typeof username === 'string' && username.trim()) {
    updates.username = username.trim().slice(0, 50);
  }

  if (typeof phone_region === 'string' && phone_region.trim()) {
    updates.phone_region = phone_region.trim().toUpperCase().slice(0, 2);
  }

  if (typeof mobile_no === 'string' && mobile_no.trim()) {
    updates.mobile_no = mobile_no.trim();
  }

  if (typeof timezone === 'string' && timezone.trim()) {
    updates.timezone = timezone.trim().slice(0, 64);
  }

  return updates;
}

async function applyProfileUpdates(userId, updates) {
  if (isFirestoreActive()) {
    return updateUserFields(userId, updates);
  }
  const pool = getPool();
  const setClauses = [];
  const params = [];
  for (const [k, v] of Object.entries(updates)) {
    setClauses.push(`${k} = ?`);
    params.push(v);
  }
  params.push(userId);
  await pool.query(`UPDATE users SET ${setClauses.join(', ')} WHERE id = ?`, params);
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ? LIMIT 1', [userId]);
  return rows && rows.length > 0 ? rows[0] : null;
}

// ======================================================
// PUT/POST /api/v1/auth/profile
// Updates allowed non-privilege metadata fields only
// ======================================================
async function updateProfile(req, res) {
  setNoStoreHeaders(res);
  try {
    const userId = req.user.id;
    const updates = extractAllowedProfileUpdates(req.body);

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No valid profile fields provided to update' });
    }

    const updatedUser = await applyProfileUpdates(userId, updates);
    invalidateUserAuthCache(req.auth?.uid || userId);
    if (updatedUser) {
      primeUserAuthCache(updatedUser);
    }

    return res.status(200).json({
      message: 'Profile updated successfully',
      user: sanitizeUserResponse(updatedUser || { ...req.user, ...updates }, req.firebaseToken || req.auth)
    });
  } catch (err) {
    console.error('[authController] Profile update error:', err.message);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
}

// ======================================================
// PUT/POST /api/v1/auth/change-credentials
// Synchronizes allowed profile metadata & invalidates cache after
// Firebase Client SDK credential updates (passwords managed by Firebase Auth).
// ======================================================
async function changeCredentials(req, res) {
  setNoStoreHeaders(res);
  try {
    const userId = req.user.id;
    const updates = extractAllowedProfileUpdates(req.body);
    let updatedUser = null;

    if (Object.keys(updates).length > 0) {
      updatedUser = await applyProfileUpdates(userId, updates);
    } else if (isFirestoreActive()) {
      updatedUser = await updateUserFields(userId, { updated_at: new Date().toISOString() });
    }

    invalidateUserAuthCache(req.auth?.uid || userId);
    if (updatedUser) {
      primeUserAuthCache(updatedUser);
    }

    return res.status(200).json({
      message: 'Credentials metadata synchronized successfully',
      user: sanitizeUserResponse(updatedUser || req.user, req.firebaseToken || req.auth)
    });
  } catch (err) {
    console.error('[authController] Credentials sync error:', err.message);
    return res.status(500).json({ error: 'Failed to synchronize credentials metadata' });
  }
}

module.exports = {
  me,
  register,
  updateProfile,
  changeCredentials
};
