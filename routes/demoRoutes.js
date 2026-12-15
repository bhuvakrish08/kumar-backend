/**
 * Demo Management Routes (Sprint 3A.1 + Cloud Firestore Compatible)
 */

const express = require('express');
const router = express.Router();
const { verifyFirebaseTokenStrict: requireAuth } = require('../middleware/verifyFirebaseToken');
const { resetDemoData } = require('../scripts/demo_reset');
const { getPool } = require('../db');
const { isFirestoreActive } = require('../src/services/dbEngine');
const { getUserById } = require('../src/services/firestore/firestoreService');

router.post('/reset', requireAuth, async (req, res) => {
  const correlationId = req.headers['x-correlation-id'] || `demo_reset_${Date.now()}`;
  const authUserId = req.user?.id;

  try {
    let dbUser = null;
    if (isFirestoreActive()) {
      dbUser = await getUserById(authUserId);
    } else {
      const pool = getPool();
      const [userRows] = await pool.query(
        'SELECT id, username, is_demo_account FROM users WHERE id = ?',
        [authUserId]
      );
      if (userRows.length > 0) dbUser = userRows[0];
    }

    if (!dbUser) {
      console.warn(`[Demo Route] [${correlationId}] 401: User not found in database for ID ${authUserId}`);
      return res.status(401).json({ error: 'Unauthorized user context' });
    }

    if (!dbUser.is_demo_account) {
      console.warn(`[Demo Route] [${correlationId}] 403 FORBIDDEN: Non-demo user '${dbUser.username}' (ID: ${dbUser.id}) attempted demo reset.`);
      return res.status(403).json({
        error: 'Demo reset is strictly restricted to verified demo accounts.'
      });
    }

    console.log(`[Demo Route] [${correlationId}] Authorized demo reset initiating for verified demo user '${dbUser.username}' (ID: ${dbUser.id})`);
    const result = await resetDemoData(dbUser.id, { correlationId });

    return res.json({
      success: true,
      message: 'Synthetic demo dataset has been reset cleanly.',
      demo_user: dbUser.username,
      contacts_count: result.contacts_count,
      commitments_count: result.commitments_count,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error(`[Demo Route] [${correlationId}] Error during demo reset:`, error.message);
    return res.status(500).json({ error: 'Failed to reset demo dataset' });
  }
});

module.exports = router;
