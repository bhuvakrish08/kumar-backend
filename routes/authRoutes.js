/**
 * Firebase Authentication Profile & Onboarding Routes (/api/v1/auth)
 *
 * Sign-in, ID token refresh, sign-out, and password reset/update are handled
 * directly by Firebase Authentication Client SDK. Backend routes verify
 * Firebase ID tokens via Firebase Admin SDK and manage Firestore profiles.
 */

const express = require('express');
const router = express.Router();

const authController = require('../controllers/authController');
const {
  verifyFirebaseToken,
  verifyFirebaseTokenStrict,
  verifyFirebaseTokenOnly
} = require('../middleware/verifyFirebaseToken');

router.get('/me', verifyFirebaseToken, authController.me);
router.post('/register', verifyFirebaseTokenOnly, authController.register);

router.put('/profile', verifyFirebaseTokenStrict, authController.updateProfile);
router.patch('/profile', verifyFirebaseTokenStrict, authController.updateProfile);
router.post('/profile', verifyFirebaseTokenStrict, authController.updateProfile);

router.put('/change-credentials', verifyFirebaseTokenStrict, authController.changeCredentials);
router.post('/change-credentials', verifyFirebaseTokenStrict, authController.changeCredentials);

module.exports = router;
