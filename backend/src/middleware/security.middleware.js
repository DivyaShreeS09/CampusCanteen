const crypto = require("crypto");
const { rateLimit, MemoryStore } = require("express-rate-limit");
const config = require("../config/env");
const logger = require("../lib/logger");
const { HttpError } = require("../lib/http");

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
const WEBHOOK = "/api/pay/webhook";
const EVENTS = "/api/events";

function requestContext(req, res, next) {
    req.id = crypto.randomUUID();
    res.set("X-Request-Id", req.id);
    const started = process.hrtime.bigint();
    res.on("finish", () => {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        // Successful fast reads are not logged: polling would drown everything else.
        const stream = req.originalUrl === EVENTS && res.statusCode === 200; // long-lived by design
        if (!stream && (res.statusCode >= 400 || ms > 1000 || !SAFE.has(req.method))) {
            logger.info("request", { id: req.id, method: req.method, path: req.originalUrl.split("?")[0], status: res.statusCode, ms: Math.round(ms) });
        }
    });
    next();
}

// Backpressure: shed load quickly instead of queueing until everything times out.
// Less important work is shed first, which keeps room for payments and orders.
// This protects the process; it is unrelated to pickup slots or order counts.
const SHARE = {
    critical: 1, // changes: placing, paying, verifying, staff actions, signing in
    normal: 0.8, // a page loading its data
    background: 0.6, // refreshing something already on screen
};
const priorityOf = (req) => {
    if (!SAFE.has(req.method)) return "critical";
    // x-refresh: re-reading something on screen because the server said it changed.
    return req.path === EVENTS || req.headers["if-none-match"] || req.headers["x-refresh"] ? "background" : "normal";
};

let inFlight = 0;
function overloadGuard(req, res, next) {
    if (req.path.startsWith("/health") || req.path === WEBHOOK) return next();
    if (inFlight >= config.limits.maxInFlight * SHARE[priorityOf(req)]) {
        res.set("Retry-After", String(1 + Math.floor(Math.random() * 4)));
        return res.status(503).json({ message: "The canteen server is very busy. Retrying shortly.", code: "OVERLOADED" });
    }
    if (req.path === EVENTS) return next(); // long-lived streams have their own cap
    inFlight += 1;
    res.once("close", () => { inFlight -= 1; });
    next();
}

// Password requests have a much smaller share of their own. A refusal here means
// nothing was processed (no attempt counted, no emailed code used), so the client
// may simply try again. Mount it before any rate limiter, which would otherwise
// count these refusals as failures against the whole campus address.
let passwordRequests = 0;
function passwordAdmission(req, res, next) {
    if (passwordRequests >= config.limits.maxPasswordRequests) {
        res.set("Retry-After", String(2 + Math.floor(Math.random() * 4)));
        return res.status(503).json({ message: "Many people are signing in right now. Please try again in a few seconds.", code: "OVERLOADED" });
    }
    passwordRequests += 1;
    res.once("close", () => { passwordRequests -= 1; });
    next();
}

/** Cross-site browser requests carry a foreign Origin; reject them for any change. */
function originCheck(req, res, next) {
    const origin = req.headers.origin;
    if (SAFE.has(req.method) || req.originalUrl === WEBHOOK || !origin || config.appOrigins.includes(origin)) return next();
    next(new HttpError(403, "Request origin is not allowed.", "BAD_ORIGIN"));
}

const limited = (options) =>
    rateLimit({
        standardHeaders: "draft-7",
        legacyHeaders: false,
        handler: (req, res) => res.status(429).json({ message: "Too many requests. Please wait a moment and try again.", code: "RATE_LIMITED" }),
        ...options,
    });

// Generous on purpose: thousands of students can share one campus NAT address.
const ipLimiter = limited({ windowMs: 60000, limit: config.limits.ipPerMinute, skip: (req) => req.originalUrl === WEBHOOK });
const authFailures = new MemoryStore();
const authFailureLimiter = limited({ windowMs: 15 * 60000, limit: config.limits.loginFailuresPerIp, skipSuccessfulRequests: true, store: authFailures, requestPropertyName: "authLimit" });
/** For a request that failed only because the server was busy: not the address's fault. */
const notHeldAgainstAddress = (req) => req.authLimit && authFailures.decrement(req.authLimit.key);
// Protects the email quota; high because a whole campus may share one address.
const mailLimiter = limited({ windowMs: 3600000, limit: config.limits.mailRequestsPerIpPerHour });
// Mount after authentication: keyed by account, not address.
const userWriteLimiter = limited({ windowMs: 60000, limit: config.limits.writesPerUserPerMinute, keyGenerator: (req) => String(req.user._id) });

module.exports = { requestContext, overloadGuard, passwordAdmission, originCheck, ipLimiter, authFailureLimiter, notHeldAgainstAddress, mailLimiter, userWriteLimiter };
