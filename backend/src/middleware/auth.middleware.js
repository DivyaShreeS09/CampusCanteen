const sessions = require("../services/sessions");
const { HttpError, wrap } = require("../lib/http");
const { safeEqual } = require("../lib/security");

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Requires a live session, a matching CSRF token on state-changing requests and,
 * unless allowed, a completed first-login password change.
 */
const authenticate = ({ allowPasswordChange = false } = {}) =>
    wrap(async (req, res, next) => {
        // Reads may use the short session cache; changes always check the database.
        const found = await sessions.load(req, { cached: SAFE.has(req.method) });
        if (!found) throw new HttpError(401, "Please sign in to continue.", "UNAUTHENTICATED");
        if (!SAFE.has(req.method) && !safeEqual(req.headers["x-csrf-token"], found.session.csrfToken)) {
            throw new HttpError(403, "Your session check failed. Refresh the page and try again.", "CSRF");
        }
        req.user = found.user;
        req.session = found.session;
        if (found.user.mustChangePassword && !allowPasswordChange) {
            throw new HttpError(403, "Change your temporary password to continue.", "PASSWORD_CHANGE_REQUIRED");
        }
        next();
    });

const protect = authenticate();

const requireRole = (...roles) => (req, res, next) =>
    roles.includes(req.user?.role) ? next() : next(new HttpError(403, "You do not have access to this.", "FORBIDDEN"));

const can = (user, permission) => user.role === "admin" || (user.role === "staff" && (user.permissions || []).includes(permission));

const requirePermission = (permission) => (req, res, next) =>
    can(req.user, permission) ? next() : next(new HttpError(403, "You do not have permission for this action.", "FORBIDDEN"));

const canteensOf = (user) => (user.role === "admin" ? ["MAIN", "SCAS"] : user.role === "staff" ? user.canteens || [] : []);

/** Throws unless the user is assigned to every listed canteen ("ALL" means both). */
function assertCanteen(user, scope) {
    const needed = scope === "ALL" ? ["MAIN", "SCAS"] : [scope];
    const mine = canteensOf(user);
    if (!needed.every((c) => mine.includes(c))) {
        throw new HttpError(403, scope === "ALL" ? "This change affects both food counters and needs access to both." : "You are not assigned to that food counter.", "FORBIDDEN_CANTEEN");
    }
}

module.exports = { authenticate, protect, requireRole, requirePermission, can, canteensOf, assertCanteen };
