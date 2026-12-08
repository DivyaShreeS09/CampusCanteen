const router = require("express").Router();
const c = require("../controllers/order.controller");
const { protect, requireRole } = require("../middleware/auth.middleware");
const { userWriteLimiter } = require("../middleware/security.middleware");

router.use(protect, requireRole("student"));
const write = userWriteLimiter;

router.post("/", write, c.createOrder);
router.get("/my", c.getMyOrders);
router.get("/:id", c.getOrder);
router.get("/:id/receipt", c.getReceipt);
router.post("/:id/cancel", write, c.cancelOrder);
router.post("/:id/complete", write, c.completeOrder);
router.post("/:id/pickup-code", write, c.newPickupCode);

module.exports = router;
