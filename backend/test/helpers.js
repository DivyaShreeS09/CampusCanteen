// Isolated environment: in-memory replica set, mocked gateway, mocked mail.
process.env.NODE_ENV = "test";
process.env.PAYMENT_PROVIDER = "mock";
process.env.MAIL_PROVIDER = "memory";
process.env.RATE_LIMIT_USER_WRITES_PER_MINUTE ??= "100000"; // limits.test.js sets
process.env.RATE_LIMIT_LOGIN_FAILURES_PER_IP ??= "100000";  // these low on purpose

const assert = require("node:assert/strict");
const crypto = require("crypto");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const app = require("../src/app");
const connectDB = require("../src/config/db");
const User = require("../src/models/User");
const MenuItem = require("../src/models/MenuItem");
const Slot = require("../src/models/Slot");
const Settings = require("../src/models/Settings");
const Order = require("../src/models/Order");
const sessions = require("../src/services/sessions");
const schedule = require("../src/services/schedule");
const gateway = require("../src/services/razorpay.service");
const { clock, istToUtc, minutesToLabel } = require("../src/lib/time");
const { invalidate } = require("../src/lib/cache");
const { hashPassword } = require("../src/lib/security");
const feed = require("../src/services/changeFeed");
const streams = require("../src/services/streams");
const mailer = require("../src/lib/mailer");

const PASSWORD = "Correct-horse-9";
let replSet;
let server;
let base;
let passwordHash;
const realNow = clock.now;

/** Pins server time to an IST moment (time still advances). Default: Monday 11:05. */
function setTime(date = "2030-01-07", minutes = 665) {
    const offset = istToUtc(date, minutes).getTime() - Date.now();
    clock.now = () => new Date(Date.now() + offset);
}

async function start() {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    await connectDB(replSet.getUri("canteen_test"));
    await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
    await feed.start(); // as in production, so caching is exercised by every test
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    passwordHash = await hashPassword(PASSWORD);
    setTime();
}

async function stop() {
    clock.now = realNow;
    streams.closeAll();
    await feed.stop();
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve) ?? resolve());
    await mongoose.disconnect();
    await replSet?.stop();
}

async function reset() {
    await Promise.all(Object.values(mongoose.models).map((m) => m.deleteMany({})));
    invalidate();
    gateway.getClient().down = false;
    mailer.reset();
    setTime();
}

/**
 * Browser-like client: keeps the session cookie and sends the CSRF token. It talks
 * to the in-process app unless another server's `origin` (and a shared session
 * `state`) is given.
 */
function client(origin, state = { cookie: "", csrf: "" }) {
    async function request(method, path, body, headers = {}) {
        const res = await fetch((origin || base) + path, {
            method,
            headers: {
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                ...(state.cookie ? { Cookie: state.cookie } : {}),
                ...(state.csrf ? { "X-CSRF-Token": state.csrf } : {}),
                ...headers,
            },
            body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        });
        const setCookie = res.headers.get("set-cookie");
        if (setCookie) state.cookie = setCookie.split(";")[0].endsWith("=") ? "" : setCookie.split(";")[0];
        const text = await res.text();
        const data = text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
        if (data?.csrfToken) state.csrf = data.csrfToken;
        return { status: res.status, body: data, headers: res.headers, setCookie };
    }
    return {
        state,
        origin,
        request,
        get: (path, headers) => request("GET", path, undefined, headers),
        post: (path, body = {}, headers) => request("POST", path, body, headers),
        put: (path, body, headers) => request("PUT", path, body, headers),
        patch: (path, body, headers) => request("PATCH", path, body, headers),
        del: (path) => request("DELETE", path),
    };
}

/** Creates a user directly and returns a signed-in client (no password hashing cost). */
async function as(role, fields = {}) {
    const suffix = crypto.randomBytes(5).toString("hex");
    const user = await User.create({
        name: fields.name || `${role} ${suffix}`,
        role,
        password: passwordHash,
        ...(role === "student" ? { email: `${suffix}@example.edu` } : { staffId: `ID${suffix}` }),
        ...(role === "staff" ? { canteens: ["MAIN", "SCAS"], permissions: [...User.PERMISSIONS] } : {}),
        ...fields,
    });
    const c = client();
    let header;
    const session = await sessions.create({ append: (_, value) => { header = value; } }, user);
    c.state.cookie = header.split(";")[0];
    c.state.csrf = session.csrfToken;
    c.user = user;
    return c;
}

async function item(fields = {}) {
    return MenuItem.create({ name: "Veg Fried Rice", price: 80, pricePaise: 8000, category: "veg", ...fields });
}

async function slot(minutes = 675, fields = {}) {
    schedule.changed();
    return Slot.create({ time: minutesToLabel(minutes), minutes, order: minutes, ...fields });
}

async function settings(fields) {
    await schedule.loadSettings();
    await Settings.updateOne({ _id: "GLOBAL" }, { $set: fields });
    schedule.changed();
}

const key = () => crypto.randomUUID();

async function eventually(check, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) assert.fail("condition was not met in time");
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

/** Opens the client's event stream and records what arrives on it. */
async function listen(who) {
    const controller = new AbortController();
    const res = await fetch(`${who.origin || base}/api/events`, { headers: { Cookie: who.state.cookie }, signal: controller.signal });
    const events = [];
    let ended = false;
    if (res.status === 200) {
        (async () => {
            const decoder = new TextDecoder();
            try {
                for await (const chunk of res.body) {
                    for (const match of decoder.decode(chunk, { stream: true }).matchAll(/event: (\w+)/g)) events.push(match[1]);
                }
            } catch { /* aborted */ }
            ended = true;
        })();
    }
    return { res, events, ended: () => ended, changes: () => events.filter((e) => e === "changed").length, close: () => controller.abort() };
}

async function placeOrder(student, { items, slotId, canteen = "MAIN", idempotencyKey = key(), extra = {} }) {
    return student.post(
        "/api/orders",
        { canteen, slotId: String(slotId), items: items.map(([i, quantity = 1]) => ({ menuItemId: String(i._id || i), quantity })), ...extra },
        { "Idempotency-Key": idempotencyKey }
    );
}

/** A ready-made world: one item, one slot, a student and a staff member. */
async function world() {
    const [food, pickup, student, staff] = await Promise.all([item(), slot(675), as("student"), as("staff")]);
    const order = async (options = {}) => {
        const res = await placeOrder(options.student || student, { items: [[food, 2]], slotId: pickup._id, ...options });
        if (res.status !== 201) throw new Error(`order failed: ${res.status} ${JSON.stringify(res.body)}`);
        return res.body;
    };
    const accept = (id) => staff.post(`/api/staff/orders/${id}/decision`, { decision: "ACCEPT" });
    /** Places, accepts and opens a payment session. */
    const awaitingPayment = async () => {
        const placed = await order();
        await accept(placed._id);
        const session = (await student.post(`/api/pay/orders/${placed._id}/start`)).body;
        return { id: placed._id, session };
    };
    const pay = (razorpayOrderId, overrides) => gateway.getClient().simulatePayment(razorpayOrderId, overrides);
    const verify = (id, { payment, signature }) => student.post(`/api/pay/orders/${id}/verify`, { razorpayPaymentId: payment.id, razorpaySignature: signature });
    const paid = async () => {
        const { id, session } = await awaitingPayment();
        const result = pay(session.razorpayOrderId);
        await verify(id, result);
        return { id, session, ...result };
    };
    const stored = (id) => Order.findById(id).select("+pickupCode").lean();
    return { food, pickup, student, staff, order, accept, awaitingPayment, pay, verify, paid, stored };
}

module.exports = {
    PASSWORD, start, stop, reset, setTime, client, as, item, slot, settings, placeOrder, world, key, eventually, listen,
    gateway, url: () => base, replSet: () => replSet,
};
