// A disposable, fully local copy of the API for browser tests and trying it out:
// in-memory MongoDB replica set, mocked payment gateway, captured email.
// It never reads .env, so it cannot reach a real database, gateway or mailbox.
//
//   node scripts/local-stack.js          API on :5199, test control on :5198
const http = require("http");
const crypto = require("crypto");

if (process.env.NODE_ENV === "production") {
    console.error("local-stack is for testing only.");
    process.exit(1);
}

const PORT = Number(process.env.PORT || 5199);
const CONTROL_PORT = Number(process.env.CONTROL_PORT || 5198);
Object.assign(process.env, {
    NODE_ENV: "development",
    PAYMENT_PROVIDER: "mock",
    MAIL_PROVIDER: "memory",
    APP_ORIGINS: process.env.APP_ORIGINS || "http://localhost:3100",
    JOBS_ENABLED: process.env.JOBS_ENABLED || "true",
});

async function main() {
    const { MongoMemoryReplSet } = require("mongodb-memory-server");
    const mongoose = require("mongoose");
    const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const mongoUri = replSet.getUri("canteen_local");

    const app = require("../src/app");
    const connectDB = require("../src/config/db");
    const jobs = require("../src/services/jobs");
    const User = require("../src/models/User");
    const Slot = require("../src/models/Slot");
    const schedule = require("../src/services/schedule");
    const Settings = require("../src/models/Settings");
    const mailer = require("../src/lib/mailer");
    const { hashPassword } = require("../src/lib/security");
    const { minutesToLabel } = require("../src/lib/time");

    await connectDB(mongoUri);
    await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
    const feed = require("../src/services/changeFeed");
    const streams = require("../src/services/streams");
    await feed.start();
    await require("./seed-dev")();
    // Tests must not depend on the time of day: force ordering open and keep one late slot.
    await Slot.create({ time: minutesToLabel(1439), minutes: 1439, order: 1439 });
    await schedule.loadSettings();
    await Settings.updateOne({ _id: "GLOBAL" }, { $set: { overrideMode: "OPEN" } });
    schedule.changed();

    // Generated per run and never stored on disk.
    const secret = () => `Local-${crypto.randomBytes(9).toString("base64url")}-7`;
    const admin = { staffId: "LOCALADMIN", password: secret() };
    const staff = { staffId: "LOCALSTAFF", password: secret() };
    await User.create({ name: "Local Admin", role: "admin", staffId: admin.staffId, password: await hashPassword(admin.password) });
    await User.create({
        name: "Local Staff", role: "staff", staffId: staff.staffId, password: await hashPassword(staff.password),
        canteens: ["MAIN", "SCAS"], permissions: [...User.PERMISSIONS],
    });

    const stopJobs = process.env.JOBS_ENABLED === "true" ? jobs.start() : async () => {};
    const server = app.listen(PORT, "127.0.0.1");
    server.keepAliveTimeout = 65000;

    const control = http.createServer((req, res) => {
        const url = new URL(req.url, "http://localhost");
        const reply = (body) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(body)); };
        if (url.pathname === "/fixtures") return reply({ admin, staff, mongoUri });
        if (url.pathname === "/mail") {
            const mail = [...mailer.outbox].reverse().find((m) => m.to === url.searchParams.get("to"));
            return reply({ code: /\b\d{6}\b/.exec(mail?.text || "")?.[0] || null });
        }
        // Simulated gateway only: refuse payment lookups, or let held payments settle.
        if (url.pathname === "/gateway") {
            const mock = require("../src/services/razorpay.service").getClient();
            if (url.searchParams.has("deny")) mock.denyLookups = url.searchParams.get("deny") === "1";
            if (url.searchParams.has("capture")) mock.captureAll();
            return reply({ denyLookups: mock.denyLookups });
        }
        res.statusCode = 404;
        reply({});
    }).listen(CONTROL_PORT, "127.0.0.1", () => console.log(`local stack ready: api :${PORT}, control :${CONTROL_PORT}`));

    const shutdown = async () => {
        streams.closeAll();
        await feed.stop();
        server.closeAllConnections();
        server.close();
        control.close();
        await stopJobs();
        await mongoose.disconnect();
        await replSet.stop();
        process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
