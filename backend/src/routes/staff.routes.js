const router = require("express").Router();
const orders = require("../controllers/staff.controller");
const settings = require("../controllers/settings.controller");
const slots = require("../controllers/slot.controller");
const { protect, requireRole, requirePermission } = require("../middleware/auth.middleware");

router.use(protect, requireRole("staff", "admin"));

const manage = requirePermission("orders:manage");
const control = requirePermission("ordering:control");
const schedule = requirePermission("schedule:manage");

// Specific sub-routes come before parameterised /:id routes.
router.get("/orders", orders.listOrders);
router.get("/orders/changes", orders.changes);
router.get("/orders/summary", orders.summary);
router.get("/orders/:id", orders.getOrderById);
router.post("/orders/:id/decision", manage, orders.decision);
router.put("/orders/:id/status", manage, orders.updateStatus);
router.post("/orders/:id/verify-pickup", manage, orders.verifyPickup);
router.post("/orders/:id/cancel", manage, orders.cancel);
router.post("/orders/:id/reconcile", manage, orders.reconcile);
router.post("/orders/:id/refund", requirePermission("refunds:issue"), orders.refund);
router.get("/demand", orders.demand);

router.get("/settings", settings.getStaffSettings);
router.put("/settings/ordering", control, settings.setOrderingStatus);
router.put("/settings/schedule", schedule, settings.setSchedule);

router.get("/slots", slots.listAll);
router.post("/slots", schedule, slots.create);
router.patch("/slots/:id", schedule, slots.update);
router.delete("/slots/:id", schedule, slots.remove);

module.exports = router;
