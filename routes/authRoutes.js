/**
 * Traditional JWT & HttpOnly Cookie Authentication Routes (/api/v1/auth)
 */

const express = require('express');
const router = express.Router();

const authController = require('../controllers/authController');
const {
  verifyJWT,
  csrfProtection,
  loginRateLimiter
} = require('../middleware/authMiddleware');

router.post('/login', loginRateLimiter, authController.login);
router.post('/register', authController.register);
router.post('/refresh', csrfProtection, authController.refresh);
router.post('/logout', csrfProtection, authController.logout);
router.get('/me', verifyJWT, authController.me);

router.put('/profile', verifyJWT, csrfProtection, authController.updateProfile);
router.post('/profile', verifyJWT, csrfProtection, authController.updateProfile);

router.put('/change-credentials', verifyJWT, csrfProtection, authController.changeCredentials);
router.post('/change-credentials', verifyJWT, csrfProtection, authController.changeCredentials);
router.put('/change-password', verifyJWT, csrfProtection, authController.changeCredentials);
router.post('/change-password', verifyJWT, csrfProtection, authController.changeCredentials);

router.post('/forgot-password', loginRateLimiter, authController.forgotPassword);
router.post('/verify-otp', loginRateLimiter, authController.verifyOtp);
router.post('/reset-password', loginRateLimiter, authController.resetPassword);

module.exports = router;
