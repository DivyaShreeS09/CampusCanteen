const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const mongoose = require("mongoose");
const config = require("./config/env");
const errorMiddleware = require("./middleware/error.middleware");
const { protect } = require("./middleware/auth.middleware");
const feed = require("./services/changeFeed");
const streams = require("./services/streams");
const { requestContext, overloadGuard, originCheck, ipLimiter } = require("./middleware/security.middleware");

const app = express();

app.disable("x-powered-by");
app.set("trust proxy", config.trustProxyHops);
app.set("query parser", "simple"); // no nested objects from query strings

app.use(requestContext);
app.use(overloadGuard);
app.use(helmet({ hsts: config.isProd ? { maxAge: 31536000, includeSubDomains: true } : false }));
app.use(cors({ origin: config.appOrigins, credentials: true, maxAge: 600 }));

// Liveness: the process is up. Readiness: it can actually serve requests.
app.get("/health", (req, res) => res.json({ ok: true }));
app.get("/health/ready", async (req, res) => {
    try {
        if (mongoose.connection.readyState !== 1) throw new Error("disconnected");
        await mongoose.connection.db.admin().command({ ping: 1 }, { maxTimeMS: 2000 });
        res.json({ ok: true, database: "up", liveUpdates: feed.healthy() });
    } catch {
        res.status(503).json({ ok: false, database: "down" });
    }
});

app.use("/api", ipLimiter);
// `verify` keeps the exact bytes Razorpay signed for the webhook HMAC.
app.use(express.json({ limit: "100kb", verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store"); // public read endpoints override this explicitly
    next();
});
app.use("/api", originCheck);

app.use("/api/auth", require("./routes/auth.routes"));
app.get("/api/events", protect, streams.open);
app.use("/api/menu", require("./routes/menu.routes"));
app.use("/api/slots", require("./routes/slot.routes"));
app.use("/api/orders", require("./routes/order.routes"));
app.use("/api/staff", require("./routes/staff.routes"));
app.use("/api/admin", require("./routes/admin.routes"));
app.use("/api/pay", require("./routes/payment.routes"));
app.use("/api/settings", require("./routes/settings.routes"));

app.use((req, res) => res.status(404).json({ message: "Not found.", code: "NOT_FOUND" }));
app.use(errorMiddleware);

module.exports = app;
