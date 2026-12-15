/**
 * Dedicated Synthetic Demo Account Provisioning Script
 *
 * Strict safety rules:
 * - Supports both Cloud Firestore and legacy MySQL via dbEngine selector
 * - Provisions isolated demo account 'dossier_demo' with is_demo_account = true, role = 'demo'
 * - Reads password strictly from DEMO_USER_PASSWORD environment variable
 * - Fails closed if DEMO_USER_PASSWORD is missing (<10 chars rejected)
 * - Never converts or modifies ordinary/real accounts (SECURITY REJECTION)
 * - Hashes password using bcryptjs with cost factor 10
 * - Idempotent across repeated executions
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('dotenv').config();

const bcrypt = require('bcryptjs');
const { getPool } = require('../db');
const { isFirestoreActive } = require('../src/services/dbEngine');
const { getFirebaseAuth, isFirebaseConfigured } = require('../config/firebase');
const {
  getUserByUsernameOrEmail,
  getUserByEmail,
  createUser,
  updateUserFields,
  linkUserFirebaseUid
} = require('../src/services/firestore/firestoreService');

function validateDemoPassword(rawPassword, { required = false } = {}) {
  if (rawPassword === undefined || rawPassword === null || String(rawPassword).trim() === '') {
    if (required) {
      console.error('❌ FATAL CONFIGURATION ERROR: DEMO_USER_PASSWORD environment variable is missing!');
      console.error('   Please define DEMO_USER_PASSWORD (minimum 10 characters) to provision a new demo account.');
      throw new Error('DEMO_USER_PASSWORD environment variable required');
    }
    return null;
  }

  const trimmed = String(rawPassword).trim();
  if (trimmed.length < 10) {
    console.error('❌ FATAL: DEMO_USER_PASSWORD must be at least 10 characters long.');
    throw new Error('DEMO_USER_PASSWORD too short (<10 chars)');
  }

  return trimmed;
}

async function syncDemoFirebaseAuth({ authClient = null, demoId, demoEmail, demoPassword } = {}) {
  const auth = authClient || getFirebaseAuth();
  const plannedUid = `dossier_user_${demoId}`;
  let fbUser = null;

  try {
    fbUser = await auth.getUserByEmail(demoEmail);
  } catch (err) {
    if (err?.code !== 'auth/user-not-found') throw err;
  }

  if (!fbUser) {
    try {
      const byUid = await auth.getUser(plannedUid);
      if (byUid && String(byUid.email || '').trim().toLowerCase() !== demoEmail) {
        throw new Error(`SECURITY REJECTION: Planned demo UID ${plannedUid} already belongs to another Firebase Auth identity.`);
      }
      fbUser = byUid;
    } catch (err) {
      if (err?.code !== 'auth/user-not-found') throw err;
    }
  }

  if (!fbUser) {
    if (!demoPassword) {
      throw new Error('DEMO_USER_PASSWORD is required to provision missing Firebase Auth user for demo account');
    }
    fbUser = await auth.createUser({
      uid: plannedUid,
      email: demoEmail,
      password: demoPassword,
      displayName: 'Dossier Demo',
      disabled: false,
      emailVerified: true
    });
  } else if (demoPassword) {
    await auth.updateUser(fbUser.uid, { password: demoPassword, disabled: false });
  }

  await linkUserFirebaseUid(demoId, fbUser.uid);
  return fbUser.uid;
}

async function setupDemoAccountFirestore({ demoUsername, demoEmail, authClient = null, syncFirebaseAuthFlag = false }) {
  const existingByUsername = await getUserByUsernameOrEmail(demoUsername);
  const existingUser = existingByUsername || (await getEmailUserSafe(demoEmail));

  if (existingUser) {
    const isDemoRole = !existingUser.role || existingUser.role === 'demo';
    if (!existingUser.is_demo_account || !isDemoRole) {
      const err = new Error(
        `SECURITY REJECTION: An existing user account with username '${existingUser.username || demoUsername}' is an ordinary (non-demo) user account (ID: ${existingUser.id}, is_demo_account: ${existingUser.is_demo_account ? 1 : 0}, role: ${existingUser.role || 'owner'}). Provisioning cannot convert an ordinary user account into a destructively resettable demo account or modify its credentials.`
      );
      console.error(`❌ ${err.message}`);
      throw err;
    }

    console.log(`ℹ️ Legitimate demo account '${demoUsername}' already exists in Firestore (ID: ${existingUser.id}, is_demo_account: true).`);

    const demoPassword = validateDemoPassword(process.env.DEMO_USER_PASSWORD, { required: false });
    const updates = {};

    if (demoPassword) {
      const existingHash = existingUser.password || existingUser.password_hash || '';
      const alreadyMatches = existingHash ? await bcrypt.compare(demoPassword, existingHash) : false;
      if (!alreadyMatches) {
        const passwordHash = await bcrypt.hash(demoPassword, 10);
        updates.password = passwordHash;
        updates.password_hash = passwordHash;
      }
    }

    if (existingUser.email !== demoEmail || existingUser.email_lower !== demoEmail) {
      updates.email = demoEmail;
    }
    if (existingUser.role !== 'demo') {
      updates.role = 'demo';
    }
    if (existingUser.isActive !== true) {
      updates.isActive = true;
    }

    if (Object.keys(updates).length > 0) {
      await updateUserFields(existingUser.id, updates);
    }

    if ((syncFirebaseAuthFlag || authClient) && isFirebaseConfigured()) {
      await syncDemoFirebaseAuth({
        authClient,
        demoId: existingUser.id,
        demoEmail,
        demoPassword
      });
    }

    console.log(`✅ Existing demo account '${demoUsername}' verified and synchronized.`);
    return existingUser.id;
  }

  const demoPassword = validateDemoPassword(process.env.DEMO_USER_PASSWORD, { required: true });
  const passwordHash = await bcrypt.hash(demoPassword, 10);

  const created = await createUser({
    username: demoUsername,
    name: 'Dossier Demo',
    full_name: 'Dossier Demo',
    email: demoEmail,
    password_hash: passwordHash,
    is_demo_account: true
  });

  if ((syncFirebaseAuthFlag || authClient) && isFirebaseConfigured()) {
    await syncDemoFirebaseAuth({
      authClient,
      demoId: created.id,
      demoEmail,
      demoPassword
    });
  }

  console.log(`✅ Dedicated Firestore demo account '${demoUsername}' created successfully (ID: ${created.id}, is_demo_account = true, role = 'demo').`);
  return created.id;
}

async function getEmailUserSafe(demoEmail) {
  return getUserByEmail(demoEmail);
}

async function setupDemoAccountMySql({ demoUsername, demoEmail }) {
  const pool = getPool();

  // 1. Check if user 'dossier_demo' already exists
  const [existing] = await pool.query(
    'SELECT id, username, password, email, is_demo_account FROM users WHERE username = ?',
    [demoUsername]
  );

  if (existing.length > 0) {
    const existingUser = existing[0];

    // Fail closed: If is_demo_account is FALSE, abort immediately!
    if (!existingUser.is_demo_account) {
      const err = new Error(
        `SECURITY REJECTION: An existing user account with username '${demoUsername}' is an ordinary (non-demo) user account (ID: ${existingUser.id}, is_demo_account: 0). Provisioning cannot convert an ordinary user account into a destructively resettable demo account or modify its credentials.`
      );
      console.error(`❌ ${err.message}`);
      throw err;
    }

    // If is_demo_account is TRUE: follow safe authorized provisioning behavior
    console.log(`ℹ️ Legitimate demo account '${demoUsername}' already exists (ID: ${existingUser.id}, is_demo_account: 1).`);

    const demoPassword = validateDemoPassword(process.env.DEMO_USER_PASSWORD, { required: false });
    if (demoPassword) {
      const pwMatches = existingUser.password ? await bcrypt.compare(demoPassword, existingUser.password) : false;
      if (!pwMatches || existingUser.email !== demoEmail) {
        const passwordHash = await bcrypt.hash(demoPassword, 10);
        await pool.query(
          'UPDATE users SET password = ?, email = ? WHERE id = ? AND is_demo_account = 1',
          [passwordHash, demoEmail, existingUser.id]
        );
        console.log(`✅ Demo account '${demoUsername}' credentials refreshed via authorized environment credential.`);
      } else {
        console.log(`✅ Existing demo account '${demoUsername}' already up to date (idempotent no-op).`);
      }
    } else {
      console.log(`✅ Existing demo account '${demoUsername}' preserved with intact credentials.`);
    }

    return existingUser.id;
  }

  // 2. Account does not exist: Provision new demo account with secure credential
  const demoPassword = validateDemoPassword(process.env.DEMO_USER_PASSWORD, { required: true });
  const passwordHash = await bcrypt.hash(demoPassword, 10);
  const [createRes] = await pool.query(
    'INSERT INTO users (username, password, email, is_demo_account) VALUES (?, ?, ?, 1)',
    [demoUsername, passwordHash, demoEmail]
  );
  const demoUserId = createRes.insertId;
  console.log(`✅ Dedicated demo account '${demoUsername}' created successfully (ID: ${demoUserId}, is_demo_account = 1).`);
  return demoUserId;
}

async function setupDemoAccount(options = {}) {
  const demoUsername = 'dossier_demo';
  const demoEmail = 'demo@dossier.local';

  console.log('🔒 Provisioning isolated synthetic demo account...');

  if (isFirestoreActive()) {
    return setupDemoAccountFirestore({
      demoUsername,
      demoEmail,
      authClient: options.authClient || null,
      syncFirebaseAuthFlag: Boolean(options.syncFirebaseAuth)
    });
  }

  return setupDemoAccountMySql({ demoUsername, demoEmail });
}

if (require.main === module) {
  setupDemoAccount({ syncFirebaseAuth: true })
    .then((id) => {
      console.log(`🎉 Demo account provisioning complete (User ID: ${id})`);
      process.exit(0);
    })
    .catch((err) => {
      console.error('❌ Demo account provisioning failed:', err.message);
      process.exit(1);
    });
}

module.exports = { setupDemoAccount, syncDemoFirebaseAuth };
