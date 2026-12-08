// What each endpoint actually asks the database, on a database of realistic size.
// Runs the real application in this process against its own disposable database
// with the profiler on; it has no option to connect anywhere else.
//   npm run query-plans                       500,000 orders, 20,000 students
//   npm run query-plans -- --orders 50000     a quicker look
process.env.NODE_ENV = "test";
process.env.PAYMENT_PROVIDER = "mock";
process.env.MAIL_PROVIDER = "memory";
process.env.RATE_LIMIT_USER_WRITES_PER_MINUTE = "100000";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const jobs = require("../src/services/jobs");
const feed = require("../src/services/changeFeed");
const mailer = require("../src/lib/mailer");
const gateway = require("../src/services/razorpay.service");
const { models } = require("../src/config/indexes");
const { hashPassword, sha256, randomToken, hmac } = require("../src/lib/security");
const { istParts, minutesToLabel } = require("../src/lib/time");
const { invalidate } = require("../src/lib/cache");
const seed = require("./seed-dev");

const arg = (name, fallback) => {
    const at = process.argv.indexOf(`--${name}`);
    return at > -1 ? Number(process.argv[at + 1]) : fallback;
};
const ORDERS = arg("orders", 500000);
const STUDENTS = arg("students", 20000);
const DAYS = 150;
const PASSWORD = "Query-plan-password-1";
const SLOW_MS = 100;

const [User, Order, Session, Slot, Settings, MenuItem, AuditLog, WebhookEvent] =
    ["User", "Order", "Session", "Slot", "Settings", "MenuItem", "AuditLog", "WebhookEvent"].map((name) => require(`../src/models/${name}`));
const id = () => new mongoose.Types.ObjectId();
const pick = (list, i) => list[i % list.length];

async function batches(collection, total, make) {
    for (let start = 0; start < total; start += 5000) {
        await collection.insertMany(Array.from({ length: Math.min(5000, total - start) }, (_, i) => make(start + i)), { ordered: false });
    }
}

async function fill() {
    await seed();
    const menu = await MenuItem.find().lean();
    const password = await hashPassword(PASSWORD);
    const students = Array.from({ length: STUDENTS }, () => id());
    const names = ["Asha", "Bala", "Chitra", "Deepak", "Esha", "Farhan", "Gokul", "Hari", "Indu", "Jeeva", "Kavya", "Lakshmi"];
    await batches(User.collection, STUDENTS, (i) => ({
        _id: students[i], name: `${pick(names, i)} ${i}`, email: `student${i}@example.edu`, role: "student", password, active: true, createdAt: new Date(Date.now() - (i % DAYS) * 86400000),
    }));
    const staff = Array.from({ length: 40 }, (_, i) => ({
        _id: id(), name: `Counter ${i}`, staffId: `STAFF${i}`, role: i ? "staff" : "admin", password, active: true,
        canteens: [i % 2 ? "SCAS" : "MAIN"], permissions: [...User.PERMISSIONS], createdAt: new Date(),
    }));
    await User.collection.insertMany(staff);

    const now = Date.now();
    const today = istParts().date;
    const live = ["PENDING", "ACCEPTED", "PAYMENT_VERIFIED", "PREPARING", "READY"];
    const closed = [...Array(90).fill("COMPLETED"), ...Array(4).fill("CANCELLED"), ...Array(3).fill("EXPIRED"), ...Array(2).fill("REJECTED"), "REFUNDED"];
    const ACTIVE_NOW = Math.min(2000, ORDERS / 10);
    await batches(Order.collection, ORDERS, (i) => {
        const active = i < ACTIVE_NOW;
        const status = active ? pick(live, i) : pick(closed, i * 7);
        // The first student has a long history, to page through.
        const student = i % 1000 === 7 ? students[0] : students[(i * 13) % STUDENTS];
        const createdAt = new Date(active ? now - (i % 3600) * 1000 : now - 86400000 - Math.floor((i / ORDERS) * DAYS * 86400000));
        const paid = ["PAYMENT_VERIFIED", "PREPARING", "READY", "COMPLETED", "REFUNDED"].includes(status);
        const food = pick(menu, i);
        const _id = id();
        return {
            _id, student, studentName: `${pick(names, i)} ${(i * 13) % STUDENTS}`, code: String(_id).slice(-6).toUpperCase(),
            canteen: i % 3 ? "MAIN" : "SCAS", status, paymentStatus: paid ? (status === "REFUNDED" ? "REFUNDED" : "PAID") : "PENDING",
            items: [{ menuItem: food._id, name: food.name, unitPricePaise: food.pricePaise, price: food.price, quantity: 1, lineTotalPaise: food.pricePaise }],
            totalPaise: food.pricePaise, totalAmount: food.price, slot: pick(["11:00 AM", "12:00 PM", "01:00 PM"], i),
            pickupDate: active ? today : istParts(createdAt).date, pickupAt: new Date(createdAt.getTime() + 3600000),
            ...(status !== "PENDING" && (paid || status === "ACCEPTED") ? { razorpayOrderId: `order_seed${i}` } : {}),
            ...(paid ? { razorpayPaymentId: `pay_seed${i}` } : {}),
            ...(status === "ACCEPTED" ? { paymentExpiresAt: new Date(now + 600000) } : {}),
            ...(i % 5000 === 3 ? { reviewFlag: "AMOUNT_MISMATCH" } : {}),
            idempotencyKey: `seed-key-${i}-0000`, refund: { status: "none" }, stockReserved: false,
            history: [{ status: "PENDING", at: createdAt }], createdAt, updatedAt: createdAt,
        };
    });
    await batches(Session.collection, STUDENTS, (i) => ({ tokenHash: sha256(`seed${i}`), user: students[i], csrfToken: "x", expiresAt: new Date(now + 86400000), createdAt: new Date() }));
    await batches(AuditLog.collection, 100000, (i) => ({ actor: pick(staff, i)._id, actorName: "Counter", actorRole: "staff", action: pick(["order.accepted", "order.ready", "menu.updated", "auth.login"], i), createdAt: new Date(now - i * 60000) }));
    await batches(WebhookEvent.collection, 100000, (i) => ({ _id: `evt_seed${i}`, event: "payment.captured", processedAt: new Date(now - i * 1000) }));
    return { students, staff };
}

async function main() {
    const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    let server;
    try {
        await connectDB(replSet.getUri("canteen_plans"));
        await Promise.all(models().map((m) => m.init()));
        const started = Date.now();
        const people = await fill();
        await Slot.create({ time: minutesToLabel(1439), minutes: 1439, order: 1439 });
        await Settings.updateOne({ _id: "GLOBAL" }, { $set: { overrideMode: "OPEN" } }, { upsert: true });
        console.log(`Filled ${ORDERS} orders, ${STUDENTS} students in ${Math.round((Date.now() - started) / 1000)} s`);

        server = app.listen(0);
        await new Promise((resolve) => server.once("listening", resolve));
        const base = `http://127.0.0.1:${server.address().port}`;
        const db = mongoose.connection.db;
        const rows = [];

        const client = () => ({ cookie: "", csrf: "" });
        async function send(who, method, url, body, headers = {}) {
            const res = await fetch(base + url, {
                method,
                headers: {
                    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                    ...(who.cookie ? { Cookie: who.cookie } : {}),
                    ...(who.csrf ? { "X-CSRF-Token": who.csrf } : {}),
                    ...headers,
                },
                body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
            });
            const cookie = res.headers.get("set-cookie");
            if (cookie) who.cookie = cookie.split(";")[0];
            const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
            if (data?.csrfToken) who.csrf = data.csrfToken;
            if (res.status >= 400) throw new Error(`${method} ${url} -> ${res.status} ${data?.code}`);
            return data;
        }

        /** Profiles one request (or job) and keeps every database operation it made. */
        async function measure(name, work) {
            invalidate(); // public caches off, so the queries behind them are seen
            await db.command({ profile: 0 });
            await db.collection("system.profile").drop().catch(() => {});
            await db.createCollection("system.profile", { capped: true, size: 16 * 1048576 });
            await db.command({ profile: 2 });
            const at = performance.now();
            const result = await work();
            const requestMs = Math.round(performance.now() - at);
            await db.command({ profile: 0 });
            const entries = await db.collection("system.profile").find({ ns: { $not: /system\./ } }).toArray();
            const operations = entries
                .filter((e) => e.planSummary || e.keysExamined !== undefined)
                .map((e) => ({
                    collection: e.ns.split(".").slice(1).join("."),
                    op: e.command?.findAndModify ? "findAndModify" : e.command?.aggregate ? "aggregate" : e.op,
                    plan: e.planSummary || "-",
                    keys: e.keysExamined || 0,
                    docs: e.docsExamined || 0,
                    returned: e.nreturned ?? e.nMatched ?? e.ndeleted ?? 0,
                    ms: e.millis,
                }));
            rows.push({ name, requestMs, operations });
            return result;
        }

        const student = client();
        const counter = client();
        const admin = client();
        await measure("sign in (student)", () => send(student, "POST", "/api/auth/login", { identifier: "student0@example.edu", password: PASSWORD }));
        await measure("sign in (staff)", () => send(counter, "POST", "/api/auth/login", { identifier: "STAFF2", password: PASSWORD }));
        await measure("sign in (admin)", () => send(admin, "POST", "/api/auth/login", { identifier: "STAFF0", password: PASSWORD }));
        await measure("who am I", () => send(student, "GET", "/api/auth/me"));
        await measure("menu", () => send(client(), "GET", "/api/menu?canteen=MAIN"));
        const slots = await measure("slots", () => send(client(), "GET", "/api/slots?canteen=MAIN"));
        await measure("ordering status", () => send(client(), "GET", "/api/settings/ordering-status"));
        await measure("sign-up: send code", () => send(client(), "POST", "/api/auth/register/start", { email: "new.person@example.edu" }));
        const code = () => mailer.outbox.at(-1).text.match(/\b\d{6}\b/)[0];
        await measure("sign-up: complete", () => send(client(), "POST", "/api/auth/register/complete", { email: "new.person@example.edu", code: code(), name: "New", password: PASSWORD }));
        await measure("forgot password", () => send(client(), "POST", "/api/auth/forgot-password", { email: "student5@example.edu" }));
        await measure("reset password", () => send(client(), "POST", "/api/auth/reset-password", { email: "student5@example.edu", code: code(), password: `${PASSWORD}-2` }));

        await measure("my active orders", () => send(student, "GET", "/api/orders/my?scope=active"));
        const first = await measure("my history, first page", () => send(student, "GET", "/api/orders/my?scope=history&limit=20"));
        let cursor = first.nextCursor;
        for (let i = 0; i < 10 && cursor; i++) cursor = (await send(student, "GET", `/api/orders/my?scope=history&limit=20&cursor=${cursor}`)).nextCursor || cursor;
        await measure("my history, 12th page", () => send(student, "GET", `/api/orders/my?scope=history&limit=20&cursor=${cursor}`));

        const menu = await send(client(), "GET", "/api/menu?canteen=MAIN");
        const place = () => send(student, "POST", "/api/orders",
            { canteen: "MAIN", slotId: slots.at(-1)._id, items: [{ menuItemId: menu[0]._id, quantity: 2 }] },
            { "Idempotency-Key": crypto.randomUUID() });
        const order = await measure("place order", place);
        await measure("one order", () => send(student, "GET", `/api/orders/${order._id}`));

        // Counter screens, which are open all day.
        for (const [name, url] of [
            ["counter: active list", "/api/staff/orders?scope=active"],
            ["counter: history", "/api/staff/orders?scope=history"],
            ["counter: all", "/api/staff/orders?scope=all"],
            ["counter: one status", "/api/staff/orders?status=PENDING"],
            ["counter: failed payments", "/api/staff/orders?status=PAYMENT_FAILED"],
            ["counter: one day", `/api/staff/orders?scope=all&date=${istParts(new Date(Date.now() - 20 * 86400000)).date}`],
            ["counter: one slot", "/api/staff/orders?slot=12:00%20PM"],
            ["counter: find by code", `/api/staff/orders?q=${order.code}&scope=all`],
            ["counter: find by name", "/api/staff/orders?q=Kavya&scope=active"],
            ["counter: name with no match, all history", "/api/staff/orders?q=Zzz&scope=all"],
            ["counter: changes", `/api/staff/orders/changes?since=${new Date(Date.now() - 10000).toISOString()}`],
            ["counter: summary", "/api/staff/orders/summary"],
            ["counter: demand", "/api/staff/demand"],
            ["counter: one order", `/api/staff/orders/${order._id}`],
            ["staff settings", "/api/staff/settings"],
            ["staff slots", "/api/staff/slots"],
            ["staff menu", "/api/menu/all"],
        ]) await measure(name, () => send(counter, "GET", url));

        await measure("accept", () => send(counter, "POST", `/api/staff/orders/${order._id}/decision`, { decision: "ACCEPT" }));
        await measure("payment link", () => send(student, "GET", `/api/pay/lookup/${order._id}`));
        const session = await measure("payment start", () => send(student, "POST", `/api/pay/orders/${order._id}/start`));
        const { payment, signature } = gateway.getClient().simulatePayment(session.razorpayOrderId);
        const raw = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: payment } } });
        await measure("payment webhook", () => send(client(), "POST", "/api/pay/webhook", raw, { "X-Razorpay-Signature": hmac("mock-webhook-secret", raw), "X-Razorpay-Event-Id": randomToken(8) }));
        await measure("payment verify (already applied)", () => send(student, "POST", `/api/pay/orders/${order._id}/verify`, { razorpayPaymentId: payment.id, razorpaySignature: signature }));
        await measure("payment check", () => send(student, "POST", `/api/pay/orders/${order._id}/check`));
        await measure("start cooking", () => send(counter, "PUT", `/api/staff/orders/${order._id}/status`, { status: "PREPARING" }));
        await measure("ready", () => send(counter, "PUT", `/api/staff/orders/${order._id}/status`, { status: "READY" }));
        const { pickupCode } = await send(student, "GET", `/api/orders/${order._id}`);
        await measure("handover", () => send(counter, "POST", `/api/staff/orders/${order._id}/verify-pickup`, { code: pickupCode }));
        await measure("student confirms", () => send(student, "POST", `/api/orders/${order._id}/complete`));
        await measure("receipt", () => send(student, "GET", `/api/orders/${order._id}/receipt`));
        const second = await place();
        await measure("student cancels", () => send(student, "POST", `/api/orders/${second._id}/cancel`));

        await measure("admin: staff list", () => send(admin, "GET", "/api/admin/staff"));
        await measure("admin: audit log", () => send(admin, "GET", "/api/admin/audit"));
        await measure("admin: audit by person", () => send(admin, "GET", `/api/admin/audit?actor=${people.staff[2]._id}`));
        await measure("admin: audit by action", () => send(admin, "GET", "/api/admin/audit?action=menu.updated"));
        await measure("background job (every minute)", () => jobs.sweep());
        await measure("admin: reconcile payments", () => send(admin, "POST", "/api/admin/reconcile"));
        await measure("sign out", () => send(student, "POST", "/api/auth/logout"));

        const wasteful = (o) => o.plan.includes("COLLSCAN") ? o.docs > 100 : o.docs > Math.max(100, o.returned * 10) || o.keys > Math.max(200, o.returned * 20);
        const size = Object.fromEntries(await Promise.all([Order, User, Session, AuditLog].map(async (m) => [m.collection.name, await m.estimatedDocumentCount()])));
        console.log(JSON.stringify(size));
        console.log("\n| Request | ms | Slowest operation | Plan | Keys | Docs | Returned |\n|---|---|---|---|---|---|---|");
        for (const row of rows) {
            // The operation that did the most work stands for the request.
            const worst = [...row.operations].sort((a, b) => b.docs + b.keys - (a.docs + a.keys) || b.ms - a.ms)[0];
            console.log(`| ${row.name} | ${row.requestMs} | ${worst ? `${worst.op} ${worst.collection} (${worst.ms} ms)` : "none"} | ${worst?.plan.slice(0, 70) || ""} | ${worst?.keys ?? ""} | ${worst?.docs ?? ""} | ${worst?.returned ?? ""} |`);
        }
        const flagged = rows.flatMap((row) => row.operations.filter((o) => wasteful(o) || o.ms > SLOW_MS).map((o) => ({ request: row.name, ...o })));
        console.log(`\n${rows.length} requests, ${rows.reduce((n, r) => n + r.operations.length, 0)} database operations; ${flagged.length} flagged (over ${SLOW_MS} ms, or examining far more than they return):`);
        for (const f of flagged) console.log(`  ${f.request}: ${f.op} ${f.collection} ${f.plan.slice(0, 80)} keys=${f.keys} docs=${f.docs} returned=${f.returned} ${f.ms} ms`);
        const out = path.join(__dirname, "..", "load-results", "query-plans.json");
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), size, rows, flagged }, null, 2));
    } finally {
        server?.closeAllConnections();
        server?.close();
        await feed.stop();
        await mongoose.disconnect();
        await replSet.stop();
    }
}

main().then(() => process.exit(0)).catch((err) => {
    console.error(err);
    process.exit(1);
});
