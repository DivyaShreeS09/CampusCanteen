const router = require("express").Router();
const c = require("../controllers/admin.controller");
const { protect, requireRole } = require("../middleware/auth.middleware");

router.use(protect, requireRole("admin"));

router.get("/staff", c.listStaff);
router.post("/staff", c.createStaff);
router.patch("/staff/:id", c.updateStaff);
router.post("/staff/:id/reset-password", c.resetStaffPassword);
router.post("/staff/:id/revoke-sessions", c.revokeSessions);
router.get("/audit", c.auditLog);
router.post("/reconcile", c.reconcile);
router.get("/diagnostics", c.diagnostics);

module.exports = router;
