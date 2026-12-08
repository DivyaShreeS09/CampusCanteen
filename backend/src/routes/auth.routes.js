const router = require("express").Router();
const c = require("../controllers/auth.controller");
const { authenticate } = require("../middleware/auth.middleware");
const { passwordAdmission, authFailureLimiter, mailLimiter } = require("../middleware/security.middleware");

router.get("/me", c.me);
router.post("/register/start", authFailureLimiter, mailLimiter, c.registerStart);
router.post("/register/complete", passwordAdmission, authFailureLimiter, c.registerComplete);
router.post("/login", passwordAdmission, authFailureLimiter, c.login);
router.post("/logout", authenticate({ allowPasswordChange: true }), c.logout);
router.post("/forgot-password", authFailureLimiter, mailLimiter, c.forgotPassword);
router.post("/reset-password", passwordAdmission, authFailureLimiter, c.resetPassword);
router.post("/change-password", authenticate({ allowPasswordChange: true }), passwordAdmission, c.changePassword);

module.exports = router;
