const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { verifyFirebaseToken, verifyFirebaseTokenStrict } = require('../middleware/verifyFirebaseToken');

router.get('/', verifyFirebaseToken, authController.me);
router.patch('/', verifyFirebaseTokenStrict, authController.updateProfile);
router.put('/', verifyFirebaseTokenStrict, authController.updateProfile);

module.exports = router;
