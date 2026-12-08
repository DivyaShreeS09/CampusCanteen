// Live updates: unchanged polls cost no database work, changes are pushed, and
// nothing about it weakens authorisation or leaves clients stuck.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const mongoose = require("mongoose");
const h = require("./helpers");
const User = require("../src/models/User");
const Order = require("../src/models/Order");
const Session = require("../src/models/Session");
const feed = require("../src/services/changeFeed");
const streams = require("../src/services/streams");
const config = require("../src/config/env");

before(h.start);
after(h.stop);
beforeEach(async () => {
    streams.closeAll();
    await h.reset();
    await settle();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Lets the change feed catch up with writes already made. */
const settle = () => sleep(300);

const { eventually, listen } = h;
const poll = (client, path, etag) => client.get(path, etag ? { "If-None-Match": etag } : {});

/** Database reads of the collections a poll could touch, while `work` runs. */
async function reads(work) {
    const db = mongoose.connection.db;
    await db.command({ profile: 0 });
    await db.collection("system.profile").drop().catch(() => {});
    await db.command({ profile: 2 });
    try {
        await work();
    } finally {
        await db.command({ profile: 0 });
    }
    const name = db.databaseName;
    return db.collection("system.profile").countDocuments({
        ns: { $in: ["orders", "sessions", "users"].map((c) => `${name}.${c}`) },
        op: { $in: ["query", "command"] },
    });
}

test("an unchanged poll is answered from memory without querying the database", async () => {
    const w = await h.world();
    await w.order();
    await settle();
    for (const [client, path] of [
        [w.student, "/api/orders/my?scope=active"],
        [w.staff, "/api/staff/orders/summary"],
        [w.staff, `/api/staff/orders/changes?since=${encodeURIComponent(new Date().toISOString())}`],
    ]) {
        const first = await poll(client, path);
        assert.equal(first.status, 200);
        const etag = first.headers.get("etag");
        assert.ok(etag, path);
        const used = await reads(async () => {
            for (let i = 0; i < 10; i++) assert.equal((await poll(client, path, etag)).status, 304, path);
        });
        assert.equal(used, 0, `${path} touched the database`);
    }
});

test("a change is visible on the next poll, only to those it concerns", async () => {
    const w = await h.world();
    const other = await h.as("student");
    const scasOnly = await h.as("staff", { canteens: ["SCAS"] });
    const placed = await w.order();
    await settle();

    const path = "/api/orders/my?scope=active";
    const mine = (await poll(w.student, path)).headers.get("etag");
    const theirs = (await poll(other, path)).headers.get("etag");
    const counter = (await poll(w.staff, "/api/staff/orders/summary")).headers.get("etag");
    const elsewhere = (await poll(scasOnly, "/api/staff/orders/summary")).headers.get("etag");

    await w.accept(placed._id);
    const updated = await eventually(async () => {
        const res = await poll(w.student, path, mine);
        return res.status === 200 && res;
    });
    assert.equal(updated.body.orders[0].status, "ACCEPTED");
    assert.notEqual(updated.headers.get("etag"), mine);
    assert.equal((await poll(w.staff, "/api/staff/orders/summary", counter)).status, 200);
    assert.equal((await poll(other, path, theirs)).status, 304, "another student's order is not their change");
    assert.equal((await poll(scasOnly, "/api/staff/orders/summary", elsewhere)).status, 304, "another canteen");
    // One student's version is useless to another.
    assert.equal((await poll(other, path, mine)).status, 200);
    assert.equal((await poll(other, path, mine)).body.orders.length, 0);
});

test("writes made outside this server's request handlers are also noticed", async () => {
    const w = await h.world();
    const placed = await w.order();
    await settle();
    const path = "/api/orders/my?scope=active";
    const etag = (await poll(w.student, path)).headers.get("etag");
    // As another instance, a job or a maintenance script would.
    await mongoose.connection.db.collection("orders").updateOne({ _id: new mongoose.Types.ObjectId(placed._id) }, { $set: { status: "ACCEPTED" } });
    await eventually(async () => (await poll(w.student, path, etag)).status === 200);
});

test("changes are pushed to the right student and canteen within seconds", async () => {
    const w = await h.world();
    const other = await h.as("student");
    const counter = await listen(w.staff);
    const mine = await listen(w.student);
    const theirs = await listen(other);
    assert.equal(mine.res.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.match(mine.res.headers.get("cache-control"), /no-transform/);
    await eventually(() => mine.events.includes("ready") && counter.events.includes("ready"));

    const placedAt = Date.now();
    const placed = await w.order();
    await eventually(() => counter.changes() > 0 && mine.changes() > 0);
    assert.ok(Date.now() - placedAt < 3000, "the counter heard about a new order promptly");

    const seen = mine.changes();
    const acceptedAt = Date.now();
    await w.accept(placed._id);
    await eventually(() => mine.changes() > seen);
    assert.ok(Date.now() - acceptedAt < 2000, "the student heard about the decision promptly");
    assert.equal(theirs.changes(), 0);
    for (const stream of [counter, mine, theirs]) stream.close();
    await eventually(() => streams.count() === 0);
});

test("streams need a session and end the moment access ends", async () => {
    assert.equal((await listen(h.client())).res.status, 401);

    const admin = await h.as("admin");
    const staff = await h.as("staff");
    const student = await h.as("student");
    const counter = await listen(staff);
    const phone = await listen(student);
    await eventually(() => streams.count() === 2);

    await student.post("/api/auth/logout");
    await eventually(() => phone.ended());
    await admin.patch(`/api/admin/staff/${staff.user._id}`, { active: false });
    await eventually(() => counter.ended());
    assert.equal(streams.count(), 0);
    assert.equal((await listen(staff)).res.status, 401);

    const fresh = await h.as("staff", { mustChangePassword: true });
    assert.equal((await listen(fresh)).res.status, 403);
});

test("cached sessions never outlive revocation or an account change", async () => {
    const staff = await h.as("staff");
    await settle();
    assert.equal((await staff.get("/api/staff/orders")).status, 200); // now cached

    // Removed by another instance or by hand: the change feed drops the cache.
    await Session.deleteMany({ user: staff.user._id });
    await eventually(async () => (await staff.get("/api/staff/orders")).status === 401);

    const second = await h.as("staff");
    await settle();
    assert.equal((await second.get("/api/auth/me")).body.user.role, "staff");
    await User.updateOne({ _id: second.user._id }, { $set: { active: false } });
    await eventually(async () => (await second.get("/api/auth/me")).body.user === null);

    // Changing anything never relies on the cache at all.
    const third = await h.as("student");
    await settle();
    await third.get("/api/orders/my");
    await Session.deleteMany({ user: third.user._id });
    assert.equal((await third.post("/api/orders/000000000000000000000000/cancel")).status, 401);
});

test("if changes cannot be tracked, polls read the database and streams are refused", async () => {
    const w = await h.world();
    const placed = await w.order();
    await settle();
    const path = "/api/orders/my?scope=active";
    const etag = (await poll(w.student, path)).headers.get("etag");
    const open = await listen(w.student);
    await eventually(() => streams.count() === 1);

    await feed.stop();
    try {
        await eventually(() => open.ended());
        assert.equal((await listen(w.student)).res.status, 503);
        await w.accept(placed._id);
        const res = await poll(w.student, path, etag);
        assert.deepEqual([res.status, res.body.orders[0].status], [200, "ACCEPTED"]);
        assert.equal((await fetch(`${h.url()}/health/ready`).then((r) => r.json())).liveUpdates, false);
    } finally {
        await feed.start();
    }
    assert.equal(feed.healthy(), true);
    // Versions from before the interruption are never honoured again.
    assert.equal((await poll(w.student, path, etag)).status, 200);
});

test("one account cannot hold unlimited streams", async () => {
    const student = await h.as("student");
    const all = [];
    for (let i = 0; i < 6; i++) all.push(await listen(student));
    await eventually(() => streams.count() === 4);
    await eventually(() => all[0].ended() && all[1].ended());
    all.forEach((s) => s.close());
});

test("under overload, background refreshes are shed before payments and orders", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const result = w.pay(session.razorpayOrderId);
    await settle();
    const etag = (await poll(w.student, "/api/orders/my")).headers.get("etag");
    const max = config.limits.maxInFlight;
    config.limits.maxInFlight = 10;
    const held = [];
    /** A request whose body never finishes stays in flight. */
    const hold = (count) => Promise.all(Array.from({ length: count }, () => new Promise((resolve) => {
        const req = http.request(`${h.url()}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": 100 } });
        req.on("error", () => {});
        req.write("{");
        held.push(req);
        setTimeout(resolve, 100);
    })));
    const background = () => poll(w.student, "/api/orders/my", etag).then((r) => r.status);
    const normal = () => w.student.get("/api/orders/my").then((r) => r.status);
    const critical = () => w.verify(id, result).then((r) => r.status);
    try {
        await hold(6);
        assert.deepEqual([await background(), await normal(), await critical()], [503, 200, 200]);
        assert.equal((await listen(w.student)).res.status, 503);
        await hold(2);
        assert.deepEqual([await background(), await normal(), await critical()], [503, 503, 200]);
        await hold(2);
        const shed = await w.verify(id, result);
        assert.deepEqual([shed.status, shed.body.code], [503, "OVERLOADED"]);
        assert.ok(Number(shed.headers.get("retry-after")) >= 1);
    } finally {
        config.limits.maxInFlight = max;
        held.forEach((req) => req.destroy());
    }
    await eventually(async () => (await background()) !== 503);
    assert.equal((await Order.findById(id).lean()).status, "PAYMENT_VERIFIED");
});

test("counters asking about the same data share one query, and still see changes", async () => {
    const w = await h.world();
    await w.order();
    const counters = await Promise.all(Array.from({ length: 6 }, () => h.as("staff")));
    const scas = await h.as("staff", { canteens: ["SCAS"] });
    await settle();
    for (const c of [...counters, scas]) await c.get("/api/auth/me"); // sessions now cached
    const used = await reads(async () => {
        for (const c of counters) assert.equal((await c.get("/api/staff/orders/summary")).body.counts.PENDING, 1);
    });
    assert.ok(used <= 1, `six counters used ${used} queries`);
    assert.equal((await scas.get("/api/staff/orders/summary")).body.counts.PENDING, 0, "never shared across canteens");
    await w.order();
    await eventually(async () => (await counters[0].get("/api/staff/orders/summary")).body.counts.PENDING === 2);
});

test("a read prompted by a push is never answered 'unchanged', and counters still share the query", async () => {
    const w = await h.world();
    await w.order();
    const counters = await Promise.all(Array.from({ length: 6 }, () => h.as("staff")));
    await settle();
    for (const c of counters) await c.get("/api/auth/me");
    const path = "/api/staff/orders/summary";
    const etag = (await poll(counters[0], path)).headers.get("etag");
    assert.equal((await counters[0].get(path, { "If-None-Match": etag, "X-Refresh": "1" })).status, 200);

    const used = await reads(async () => {
        const all = await Promise.all(counters.map((c) => c.get(path, { "X-Refresh": "1" })));
        assert.ok(all.every((r) => r.status === 200 && r.body.counts.PENDING === 1));
    });
    assert.ok(used <= 3, `six simultaneous refreshes used ${used} queries`);

    // Read straight after the write, before this server's version could have caught up.
    await w.order();
    assert.equal((await counters[1].get(path, { "X-Refresh": "1" })).body.counts.PENDING, 2);
});

test("a shared refresh never returns a query that began before it was asked", async () => {
    const { sharedByVersion } = require("../src/services/conditional");
    const running = [];
    const load = () => new Promise((resolve) => running.push(resolve));
    const ask = () => sharedByVersion({ headers: { "x-refresh": "1" } }, "probe", ["c:MAIN"], load);
    const first = ask();
    await sleep(5);
    const later = [ask(), ask()];
    await sleep(5);
    assert.equal(running.length, 1, "the second query waits for the first");
    running[0]("before");
    assert.equal(await first, "before");
    await sleep(5);
    assert.equal(running.length, 2);
    running[1]("after");
    assert.deepEqual(await Promise.all(later), ["after", "after"]);
});

test("beyond the stream limit clients are told to poll, and a reconnection storm settles", async () => {
    const students = await Promise.all(Array.from({ length: 50 }, () => h.as("student")));
    const max = config.limits.maxStreams;
    config.limits.maxStreams = 5;
    try {
        const first = [];
        for (const s of students.slice(0, 8)) first.push(await listen(s));
        assert.deepEqual(first.map((s) => s.res.status), [200, 200, 200, 200, 200, 503, 503, 503]);
        const wait = Number(first[7].res.headers.get("retry-after"));
        assert.ok(wait >= 10 && wait <= 30, "refused clients are spread out");
        assert.equal((await students[7].get("/api/orders/my")).status, 200, "and can still poll");
        first[0].close();
        await eventually(() => streams.count() === 4);
        const next = await listen(students[7]);
        assert.equal(next.res.status, 200);
        [...first, next].forEach((s) => s.close());
        await eventually(() => streams.count() === 0);
    } finally {
        config.limits.maxStreams = max;
    }

    const listeners = () => ["change", "revoked", "down"].map((e) => feed.events.listenerCount(e));
    const before = listeners();
    // 200 streams, opened 50 at a time: some machines refuse that many connections in one instant.
    const everyone = async () => {
        const all = [...students, ...students, ...students, ...students];
        const open = [];
        for (let i = 0; i < all.length; i += 50) open.push(...await Promise.all(all.slice(i, i + 50).map(listen)));
        return open;
    };
    for (let round = 0; round < 3; round++) {
        const open = await everyone();
        assert.equal(open.filter((s) => s.res.status === 200).length, 200);
        await eventually(() => streams.count() === 200);
        // Alternate between phones vanishing and the server dropping everyone (a restart).
        if (round % 2) streams.closeAll();
        else open.forEach((s) => s.close());
        await eventually(() => streams.count() === 0);
        if (round % 2) await eventually(() => open.every((s) => s.ended()));
    }
    assert.deepEqual(listeners(), before, "nothing accumulates across reconnections");
    assert.equal((await students[0].get("/api/orders/my")).status, 200);
});
