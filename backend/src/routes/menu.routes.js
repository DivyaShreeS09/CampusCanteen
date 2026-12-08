const router = require("express").Router();
const c = require("../controllers/menu.controller");
const { protect, requireRole, requirePermission } = require("../middleware/auth.middleware");

const manage = [protect, requireRole("staff", "admin"), requirePermission("menu:manage")];

router.get("/", c.getMenu); // public
router.get("/all", protect, requireRole("staff", "admin"), c.getAllMenuAdmin);
router.get("/suggest", manage, c.suggestSection);
router.post("/", manage, c.createMenuItem);
router.put("/:id", manage, c.updateMenuItem);
router.patch("/:id/availability", manage, c.toggleAvailability);
router.patch("/:id/stock", manage, c.setStock);
router.patch("/:id/archive", manage, c.setArchived);

module.exports = router;
