const router = require("express").Router();
const c = require("../controllers/payment.controller");
const config = require("../config/env");
const { protect, requireRole } = require("../middleware/auth.middleware");
const { userWriteLimiter } = require("../middleware/security.middleware");

// Called by Razorpay's servers only; authenticated by the signature over the raw body.
router.post("/webhook", c.webhook);

const student = [protect, requireRole("student")];
router.get("/lookup/:ref", student, c.lookup);
router.post("/orders/:id/start", student, userWriteLimiter, c.start);
router.post("/orders/:id/verify", student, userWriteLimiter, c.verify);
router.post("/orders/:id/check", student, userWriteLimiter, c.check);
if (config.payments.provider === "mock") router.post("/orders/:id/mock-pay", student, c.mockPay);

module.exports = router;
