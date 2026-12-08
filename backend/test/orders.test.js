const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const crypto = require("crypto");
const h = require("./helpers");
const Order = require("../src/models/Order");
const MenuItem = require("../src/models/MenuItem");
const { istToUtc } = require("../src/lib/time");
const { TRANSITIONS, tryTransition } = require("../src/services/orderState");
const jobs = require("../src/services/jobs");

before(h.start);
after(h.stop);
beforeEach(h.reset);

test("prices and totals come from the database, in integer paise, as a snapshot", async () => {
    const w = await h.world();
    const base = { items: [[w.food, 3]], slotId: w.pickup._id };

    const tampered = await w.student.post("/api/orders", { canteen: "MAIN", slotId: String(w.pickup._id), totalAmount: 1, items: [{ menuItemId: String(w.food._id), quantity: 3, price: 0.01 }] }, { "Idempotency-Key": h.key() });
    assert.equal(tampered.status, 400);

    const res = await h.placeOrder(w.student, base);
    assert.equal(res.status, 201);
    assert.equal(res.body.totalPaise, 24000);
    await MenuItem.updateOne({ _id: w.food._id }, { pricePaise: 9999, price: 99.99, name: "Renamed" });
    const later = (await w.student.get(`/api/orders/${res.body._id}`)).body;
    assert.equal(later.totalPaise, 24000);
    assert.deepEqual(later.items[0], { menuItem: String(w.food._id), name: "Veg Fried Rice", quantity: 3, unitPricePaise: 8000 });

    const stale = await h.placeOrder(w.student, { ...base, extra: { expectedTotalPaise: 24000 } });
    assert.equal(stale.body.code, "PRICE_CHANGED");
    assert.equal(stale.body.details.totalPaise, 29997);
});

test("quantity, item and canteen validation", async () => {
    const w = await h.world();
    const slotId = w.pickup._id;
    for (const quantity of [0, -1, 1.5, 51, "2"]) {
        assert.equal((await h.placeOrder(w.student, { items: [[w.food, quantity]], slotId })).status, 400, `quantity ${quantity}`);
    }
    assert.equal((await h.placeOrder(w.student, { items: [], slotId })).status, 400);
    assert.equal((await h.placeOrder(w.student, { items: [["nonsense", 1]], slotId })).status, 400);
    assert.equal((await h.placeOrder(w.student, { items: [[new mongoose.Types.ObjectId(), 1]], slotId })).body.code, "ITEM_UNAVAILABLE");

    for (const fields of [{ available: false }, { archived: true }, { availableAt: { MAIN: false, SCAS: true } }]) {
        const blocked = await h.item(fields);
        assert.equal((await h.placeOrder(w.student, { items: [[blocked, 1]], slotId })).body.code, "ITEM_UNAVAILABLE", JSON.stringify(fields));
    }
    // The SCAS-only item is fine at SCAS: any student may use either canteen.
    const scas = await h.item({ availableAt: { MAIN: false, SCAS: true } });
    assert.equal((await h.placeOrder(w.student, { items: [[scas, 1]], slotId, canteen: "SCAS" })).status, 201);
    assert.equal((await w.student.get("/api/orders/not-an-id")).status, 404);
});

test("invalid, inactive, expired, wrong-canteen and wrong-day slots are rejected", async () => {
    const w = await h.world(); // server time is Monday 11:05 IST
    const cases = {
        missing: new mongoose.Types.ObjectId(),
        expired: (await h.slot(570))._id,
        inactive: (await h.slot(700, { active: false }))._id,
        otherCanteen: (await h.slot(710, { canteen: "SCAS" }))._id,
        otherDay: (await h.slot(720, { days: [2] }))._id,
    };
    await h.settings({ overrideMode: "OPEN" });
    for (const [name, slotId] of Object.entries(cases)) {
        assert.equal((await h.placeOrder(w.student, { items: [[w.food, 1]], slotId })).body.code, "SLOT_UNAVAILABLE", name);
    }
    const listed = (await h.client().get("/api/slots?canteen=MAIN")).body;
    assert.deepEqual(listed.map((s) => s.time), ["11:15 AM"]);
    assert.equal(listed[0].pickupDate, "2030-01-07");
    assert.equal(listed[0].pickupAt, istToUtc("2030-01-07", 675).toISOString());
});

test("there is no capacity limit: every valid order for one slot is accepted", async () => {
    const w = await h.world();
    const students = await Promise.all(Array.from({ length: 20 }, () => h.as("student")));
    const results = await Promise.all(
        Array.from({ length: 200 }, (_, i) => h.placeOrder(students[i % 20], { items: [[w.food, 1]], slotId: w.pickup._id }))
    );
    assert.deepEqual([...new Set(results.map((r) => r.status))], [201]);
    assert.equal(await Order.countDocuments({ slotId: w.pickup._id }), 200);
    const demand = (await w.staff.get("/api/staff/demand?date=2030-01-07")).body;
    assert.equal(demand.slots[0].pending, 200);
});

test("a slot created during the day takes any number of orders and carries no limit", async () => {
    const w = await h.world();
    const created = await w.staff.post("/api/staff/slots", { time: "12:30", canteen: "MAIN" });
    assert.equal(created.status, 201);
    assert.deepEqual(Object.keys(created.body).sort(), ["_id", "active", "canteen", "days", "minutes", "time"]);
    const listed = (await h.client().get("/api/slots?canteen=MAIN")).body.find((s) => s._id === created.body._id);
    assert.deepEqual(Object.keys(listed).sort(), ["_id", "pickupAt", "pickupDate", "time"]);

    // One student, many separate orders, and many students: all accepted.
    const students = await Promise.all(Array.from({ length: 25 }, () => h.as("student")));
    const results = [];
    for (let wave = 0; wave < 6; wave++) { // 100 at a time: a burst bigger than the OS accept queue only tests the OS
        results.push(...(await Promise.all(Array.from({ length: 100 }, (_, i) =>
            h.placeOrder(wave === 0 ? students[0] : students[i % 25], { items: [[w.food, 1]], slotId: created.body._id })))));
    }
    assert.deepEqual([...new Set(results.map((r) => r.status))], [201]);
    assert.equal(await Order.countDocuments({ slotId: created.body._id }), 600);
    assert.ok((await h.client().get("/api/slots?canteen=MAIN")).body.some((s) => s._id === created.body._id), "the slot is still offered");
});

test("duplicate submissions create exactly one order", async () => {
    const w = await h.world();
    const key = h.key();
    const options = { items: [[w.food, 1]], slotId: w.pickup._id, idempotencyKey: key };
    const results = await Promise.all(Array.from({ length: 25 }, () => h.placeOrder(w.student, options)));
    assert.equal(await Order.countDocuments(), 1);
    assert.equal(new Set(results.map((r) => r.body._id)).size, 1);
    assert.equal(results.filter((r) => r.status === 201).length, 1);

    // A retry after a lost response still returns the order, even once ordering has closed.
    await h.settings({ overrideMode: "CLOSED" });
    assert.equal((await h.placeOrder(w.student, options)).status, 200);
    assert.equal((await h.placeOrder(w.student, { ...options, items: [[w.food, 2]] })).status, 422);
    assert.equal((await w.student.post("/api/orders", {})).status, 400, "key is mandatory");
});

test("concurrent staff decisions have exactly one winner", async () => {
    const w = await h.world();
    const second = await h.as("staff");
    const placed = await w.order();
    const path = `/api/staff/orders/${placed._id}/decision`;
    const results = await Promise.all([
        w.staff.post(path, { decision: "ACCEPT" }), second.post(path, { decision: "ACCEPT" }),
        w.staff.post(path, { decision: "REJECT" }), second.post(path, { decision: "REJECT" }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
    assert.equal((await w.stored(placed._id)).history.length, 2);
});

test("approval racing a student cancellation never produces a contradiction", async () => {
    const w = await h.world();
    for (let i = 0; i < 8; i++) {
        const placed = await w.order();
        const [accepted, cancelled] = await Promise.all([w.accept(placed._id), w.student.post(`/api/orders/${placed._id}/cancel`)]);
        const order = await w.stored(placed._id);
        const trail = order.history.map((e) => e.status).join(">");
        // Either cancel wins outright, or accept happens first and cancel follows it.
        assert.ok(["PENDING>CANCELLED", "PENDING>ACCEPTED>CANCELLED", "PENDING>ACCEPTED"].includes(trail), trail);
        if (trail === "PENDING>CANCELLED") assert.equal(accepted.status, 409);
        if (trail === "PENDING>ACCEPTED") assert.equal(cancelled.status, 409);
    }
});

test("illegal transitions, skipped stages and unpaid preparation are refused", async () => {
    const w = await h.world();
    const placed = await w.order();
    const status = (s) => w.staff.put(`/api/staff/orders/${placed._id}/status`, { status: s });
    assert.equal((await status("PREPARING")).status, 409);
    assert.equal((await status("READY")).status, 409);
    assert.equal((await status("COMPLETED")).status, 400);
    await w.accept(placed._id);
    assert.equal((await status("PREPARING")).status, 409, "unpaid orders are never prepared");
    assert.equal((await w.student.post(`/api/orders/${placed._id}/complete`)).status, 409);

    const done = await w.paid();
    await Order.updateOne({ _id: done.id }, { status: "COMPLETED" });
    assert.equal((await w.staff.post(`/api/staff/orders/${done.id}/cancel`, { reason: "too late" })).status, 409);
    assert.equal((await w.student.post(`/api/orders/${done.id}/cancel`)).status, 409);

    assert.deepEqual(TRANSITIONS.COMPLETED, []);
    assert.equal(await tryTransition({ _id: done.id }, "CANCELLED"), null);
});

test("pickup needs the student's PIN, then confirmation; both are idempotent", async () => {
    const w = await h.world();
    const { id } = await w.paid();
    await w.staff.put(`/api/staff/orders/${id}/status`, { status: "PREPARING" });
    await w.staff.put(`/api/staff/orders/${id}/status`, { status: "READY" });

    const mine = (await w.student.get(`/api/orders/${id}`)).body;
    assert.match(mine.pickupCode, /^\d{6}$/);
    for (const path of [`/api/staff/orders/${id}`, "/api/staff/orders"]) {
        assert.ok(!JSON.stringify((await w.staff.get(path)).body).includes("pickupCode"), "staff never receive the PIN");
    }
    assert.equal((await w.student.post(`/api/orders/${id}/complete`)).body.code, "PICKUP_NOT_VERIFIED");

    const verify = (code) => w.staff.post(`/api/staff/orders/${id}/verify-pickup`, { code });
    const wrong = mine.pickupCode === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) assert.equal((await verify(wrong)).body.code, "BAD_PIN");
    assert.equal((await verify(mine.pickupCode)).status, 423, "locked after five wrong PINs");
    const fresh = (await w.student.post(`/api/orders/${id}/pickup-code`)).body.pickupCode;
    assert.equal((await verify(fresh)).body.status, "PICKUP_VERIFIED");
    assert.equal((await verify(fresh)).status, 200);
    assert.equal((await w.student.post(`/api/orders/${id}/complete`)).body.status, "COMPLETED");
    assert.equal((await w.student.post(`/api/orders/${id}/complete`)).body.status, "COMPLETED");
    assert.equal((await verify(fresh)).status, 200);
    assert.equal((await w.stored(id)).history.filter((e) => e.status === "COMPLETED").length, 1);
});

test("staff are confined to their assigned canteens and permissions", async () => {
    const w = await h.world();
    const scasStaff = await h.as("staff", { canteens: ["SCAS"] });
    const placed = await w.order(); // MAIN
    assert.equal((await scasStaff.get(`/api/staff/orders/${placed._id}`)).status, 404);
    assert.equal((await scasStaff.post(`/api/staff/orders/${placed._id}/decision`, { decision: "ACCEPT" })).status, 404);
    assert.equal((await scasStaff.get("/api/staff/orders")).body.orders.length, 0);
    assert.equal((await scasStaff.get("/api/staff/orders?canteen=MAIN")).status, 403);
    assert.equal((await scasStaff.patch(`/api/menu/${w.food._id}/availability`, { canteen: "MAIN", available: false })).status, 403);
    assert.equal((await scasStaff.patch(`/api/menu/${w.food._id}/availability`, { canteen: "SCAS", available: false })).status, 200);
    assert.equal((await scasStaff.put(`/api/menu/${w.food._id}`, { price: 1 })).status, 403);
    assert.equal((await scasStaff.put("/api/staff/settings/ordering", { global: { mode: "CLOSED" } })).status, 403);
    assert.equal((await scasStaff.put("/api/staff/settings/ordering", { canteens: { MAIN: { mode: "CLOSED" } } })).status, 403);

    const viewer = await h.as("staff", { permissions: [] });
    assert.equal((await viewer.post(`/api/staff/orders/${placed._id}/decision`, { decision: "ACCEPT" })).status, 403);
    assert.equal((await viewer.post(`/api/staff/orders/${placed._id}/refund`)).status, 403);

    const other = await h.as("student");
    assert.equal((await other.get(`/api/orders/${placed._id}`)).status, 404);
    assert.equal((await other.post(`/api/orders/${placed._id}/cancel`)).status, 404);
});

test("global and per-canteen switches act independently", async () => {
    const w = await h.world();
    const state = async () => (await h.client().get("/api/settings/ordering-status")).body.canteens;
    const put = (body) => w.staff.put("/api/staff/settings/ordering", body);

    await put({ canteens: { MAIN: { mode: "CLOSED", message: "Gas repair" } } });
    assert.deepEqual([(await state()).MAIN.open, (await state()).SCAS.open], [false, true]);
    const blocked = await h.placeOrder(w.student, { items: [[w.food, 1]], slotId: w.pickup._id });
    assert.equal(blocked.status, 403);
    assert.match(blocked.body.message, /Gas repair/);

    await put({ global: { mode: "OPEN" } });
    assert.equal((await state()).MAIN.open, false, "a canteen closure beats a global open");
    await put({ global: { mode: "CLOSED" }, canteens: { MAIN: { mode: "OPEN" } } });
    assert.deepEqual([(await state()).MAIN.open, (await state()).SCAS.open], [false, false]);
    await put({ global: { mode: "AUTO" }, canteens: { MAIN: { mode: "AUTO" } } });
    h.setTime("2030-01-07", 960); // 16:00
    assert.equal((await state()).MAIN.open, false);
    await put({ canteens: { SCAS: { mode: "OPEN" } } });
    assert.deepEqual([(await state()).MAIN.open, (await state()).SCAS.open], [false, true]);
});

test("schedule edits, operating days, holidays and closures apply immediately in IST", async () => {
    const w = await h.world();
    const open = async () => (await h.client().get("/api/settings/ordering-status")).body.canteens.MAIN.open;
    const put = async (body) => assert.equal((await w.staff.put("/api/staff/settings/schedule", body)).status, 200);

    h.setTime("2030-01-07", 600);
    assert.equal(await open(), false, "10:00 is outside the default windows");
    await put({ windows: [{ canteen: "MAIN", start: "09:00", end: "10:30" }] });
    assert.equal(await open(), true);
    await put({ operatingDays: { MAIN: [2, 3] } });
    assert.equal(await open(), false);
    await put({ operatingDays: { MAIN: [1] }, holidays: [{ date: "2030-01-07", canteen: "ALL", reason: "Pongal" }] });
    assert.equal(await open(), false);
    assert.deepEqual((await h.client().get("/api/slots?canteen=MAIN")).body, []);
    await put({ holidays: [], closures: [{ from: istToUtc("2030-01-07", 590), to: istToUtc("2030-01-07", 700), canteen: "MAIN" }] });
    assert.equal(await open(), false);
    await put({ closures: [] });
    assert.equal(await open(), true);

    const created = await w.staff.post("/api/staff/slots", { time: "13:15", canteen: "MAIN" });
    assert.equal(created.body.time, "01:15 PM");
    assert.equal((await w.staff.post("/api/staff/slots", { time: "13:15", canteen: "MAIN" })).status, 409);
    await w.staff.patch(`/api/staff/slots/${created.body._id}`, { active: false });
    assert.equal((await h.client().get("/api/slots?canteen=MAIN")).body.length, 1);
    assert.equal((await w.staff.del(`/api/staff/slots/${created.body._id}`)).status, 204);
    assert.equal((await w.staff.put("/api/staff/settings/schedule", { windows: [{ canteen: "MAIN", start: "12:00", end: "11:00" }] })).status, 400);

    const scasOnly = await h.as("staff", { canteens: ["SCAS"] });
    assert.equal((await scasOnly.put("/api/staff/settings/schedule", { windows: [{ canteen: "SCAS", start: "09:00", end: "10:30" }] })).status, 200);
    assert.equal(await open(), true, "MAIN windows survive a SCAS-only edit");
});

test("food stock is reserved, never oversold, and returned once", async () => {
    const w = await h.world();
    await MenuItem.updateOne({ _id: w.food._id }, { "stock.MAIN": 10 });
    const results = await Promise.all(Array.from({ length: 12 }, () => h.placeOrder(w.student, { items: [[w.food, 2]], slotId: w.pickup._id })));
    assert.equal(results.filter((r) => r.status === 201).length, 5);
    assert.ok(results.filter((r) => r.status !== 201).every((r) => r.body.code === "OUT_OF_STOCK"));
    assert.equal((await MenuItem.findById(w.food._id)).stock.MAIN, 0);
    assert.equal((await h.client().get("/api/menu?canteen=MAIN")).body[0].soldOut, true);

    const id = results.find((r) => r.status === 201).body._id;
    await Promise.all([w.student.post(`/api/orders/${id}/cancel`), w.student.post(`/api/orders/${id}/cancel`)]);
    assert.equal((await MenuItem.findById(w.food._id)).stock.MAIN, 2);
});

test("menu is cached with ETags and invalidated by staff edits", async () => {
    const w = await h.world();
    const first = await h.client().get("/api/menu?canteen=MAIN");
    const etag = first.headers.get("etag");
    assert.match(first.headers.get("cache-control"), /public/);
    assert.equal((await h.client().get("/api/menu?canteen=MAIN", { "If-None-Match": etag })).status, 304);
    await w.staff.put(`/api/menu/${w.food._id}`, { price: 90 });
    const next = await h.client().get("/api/menu?canteen=MAIN", { "If-None-Match": etag });
    assert.equal(next.status, 200);
    assert.equal(next.body[0].pricePaise, 9000);
    await w.staff.patch(`/api/menu/${w.food._id}/archive`, { archived: true });
    assert.deepEqual((await h.client().get("/api/menu?canteen=MAIN")).body, []);
    assert.equal((await w.staff.put(`/api/menu/${w.food._id}`, { image: "javascript:alert(1)" })).status, 400);
    assert.equal((await w.staff.put(`/api/menu/${w.food._id}`, { image: "//evil.example/x.png" })).status, 400);
});

async function history(count, student) {
    const base = Date.parse("2029-06-01T05:00:00Z");
    // Every third group shares a timestamp to exercise the _id tie-break.
    await Order.collection.insertMany(Array.from({ length: count }, (_, i) => ({
        student: student._id, studentName: student.name, canteen: "MAIN", status: i % 2 ? "COMPLETED" : "CANCELLED",
        paymentStatus: "PENDING", totalPaise: 100, totalAmount: 1, items: [{ name: "Tea", price: 1, quantity: 1 }],
        createdAt: new Date(base + Math.floor(i / 3) * 1000), updatedAt: new Date(base + (count - i) * 1000),
    })));
}

async function walk(client, path, limit, onPage) {
    const seen = [];
    let cursor = null;
    do {
        const res = await client.get(`${path}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
        assert.equal(res.status, 200);
        seen.push(...res.body.orders);
        cursor = res.body.nextCursor;
        await onPage?.(seen.length);
    } while (cursor);
    return seen;
}

test("history is newest-first and paginates without gaps or duplicates during live updates", async () => {
    const w = await h.world();
    await history(47, w.student.user);
    const mutate = async (n) => {
        if (n !== 10) return;
        // A new order and status changes arrive between pages.
        await w.order();
        await Order.updateMany({ status: "COMPLETED" }, { $set: { updatedAt: new Date() } });
    };
    for (const [client, path] of [[w.student, "/api/orders/my?scope=history"], [w.staff, "/api/staff/orders?scope=history"]]) {
        const seen = await walk(client, path, 10, client === w.student ? mutate : undefined);
        assert.equal(seen.length, 47);
        assert.equal(new Set(seen.map((o) => o._id)).size, 47);
        const sorted = [...seen].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b._id.localeCompare(a._id));
        assert.deepEqual(seen.map((o) => o._id), sorted.map((o) => o._id));
    }
    const active = (await w.student.get("/api/orders/my?scope=active")).body.orders;
    assert.equal(active.length, 1);
    assert.equal((await w.student.get("/api/orders/my?cursor=junk")).status, 400);
    assert.equal((await w.student.get("/api/orders/my?limit=500")).status, 400);
    assert.equal((await w.staff.get("/api/staff/orders?limit=101")).status, 400);
    assert.equal((await w.staff.get("/api/staff/orders?scope=all")).body.orders.length, 30, "bounded by default");
});

test("orders placed in the same millisecond still page in one stable order", async () => {
    const w = await h.world();
    const at = new Date(Date.now() - 3600000);
    await Order.insertMany(Array.from({ length: 23 }, () => ({
        student: w.student.user._id, studentName: "Same Time", canteen: "MAIN", status: "COMPLETED", paymentStatus: "PAID",
        totalPaise: 100, totalAmount: 1, items: [{ name: "Tea", price: 1, quantity: 1 }], createdAt: at, updatedAt: at,
    })), { timestamps: false });
    for (const [client, path] of [[w.student, "/api/orders/my?scope=history"], [w.staff, "/api/staff/orders?scope=history"]]) {
        const ids = (await walk(client, path, 5)).map((o) => o._id);
        assert.deepEqual(ids, [...ids].sort().reverse(), "ties break by id, newest first");
        assert.equal(new Set(ids).size, 23);
    }
});

test("staff search, filters and incremental changes", async () => {
    const w = await h.world();
    const placed = await w.order();
    const find = async (query) => (await w.staff.get(`/api/staff/orders?${query}`)).body.orders.length;
    assert.equal(await find(`q=${placed.code}`), 1);
    assert.equal(await find(`q=${encodeURIComponent(w.student.user.name.slice(0, 5))}`), 1);
    assert.equal(await find(`q=${encodeURIComponent(".*")}`), 0, "search text is not a pattern");
    assert.equal(await find("slot=11%3A15%20AM&canteen=MAIN&status=PENDING"), 1);
    assert.equal(await find("canteen=SCAS"), 0);
    assert.equal(await find("date=2001-01-01"), 0);

    const since = new Date().toISOString();
    await w.accept(placed._id);
    const changes = (await w.staff.get(`/api/staff/orders/changes?since=${since}`)).body;
    assert.equal(changes.orders[0].status, "ACCEPTED");
    assert.equal((await w.staff.get("/api/staff/orders/summary")).body.counts.ACCEPTED, 1);
});

test("order lists, live updates and dashboards use indexes, never a collection scan", async () => {
    const w = await h.world();
    const placed = await w.order();
    const db = mongoose.connection.db;
    await db.command({ profile: 2 });
    try {
        const requests = [
            [w.student, "/api/orders/my?scope=active"],
            [w.student, "/api/orders/my?scope=history"],
            [w.student, `/api/orders/${placed._id}`],
            [w.staff, "/api/staff/orders?scope=active"],
            [w.staff, "/api/staff/orders?scope=history"],
            [w.staff, "/api/staff/orders?status=PENDING&canteen=MAIN"],
            [w.staff, `/api/staff/orders?q=${placed.code}`],
            [w.staff, `/api/staff/orders/changes?since=${new Date(Date.now() - 60000).toISOString()}`],
            [w.staff, "/api/staff/orders/summary"],
            [w.staff, "/api/staff/demand"],
        ];
        for (const [client, path] of requests) assert.equal((await client.get(path)).status, 200, path);
    } finally {
        await db.command({ profile: 0 });
    }
    const entries = await db.collection("system.profile").find({ ns: `${db.databaseName}.orders`, planSummary: { $exists: true } }).toArray();
    assert.ok(entries.length >= 10, `only ${entries.length} order queries were profiled`);
    assert.deepEqual(entries.filter((e) => e.planSummary.includes("COLLSCAN")).map((e) => JSON.stringify(e.command.filter || e.command.pipeline?.[0])), []);
});

test("sign-in and payment lookups examine a handful of documents, however many exist", async () => {
    const w = await h.world();
    const paid = await w.paid();
    // Enough other accounts and orders that walking them all would show.
    const many = Array.from({ length: 300 }, (_, i) => i);
    const template = await mongoose.connection.db.collection("orders").findOne({});
    await mongoose.connection.db.collection("users").insertMany(many.map((i) => ({
        name: `Other ${i}`, email: `other${i}@example.edu`, role: "student", password: "x", createdAt: new Date(),
    })).concat(many.map((i) => ({ name: `Staff ${i}`, staffId: `OTHER${i}`, role: "staff", password: "x", createdAt: new Date() }))));
    await mongoose.connection.db.collection("orders").insertMany(many.map((i) => {
        const { _id, ...copy } = template;
        const lastMonth = new Date(Date.now() - 30 * 86400000);
        const row = { ...copy, createdAt: lastMonth, updatedAt: lastMonth, student: new mongoose.Types.ObjectId(), razorpayOrderId: `order_other${i}`, razorpayPaymentId: `pay_other${i}`, idempotencyKey: `other-${i}`, code: `OT${i}` };
        // Old, closed and unpaid: what piles up over months and the sweep must not re-read.
        if (i % 2) return row;
        delete row.razorpayPaymentId;
        return { ...row, status: i % 4 ? "EXPIRED" : "CANCELLED", paymentStatus: "PENDING", stockReserved: false };
    }));

    const db = mongoose.connection.db;
    const since = new Date();
    await db.command({ profile: 2 });
    try {
        const anyone = h.client();
        assert.equal((await anyone.post("/api/auth/login", { identifier: w.student.user.email, password: h.PASSWORD })).status, 200);
        assert.equal((await h.client().post("/api/auth/login", { identifier: w.staff.user.staffId, password: h.PASSWORD })).status, 200);
        assert.equal((await h.client().post("/api/auth/register/start", { email: "new@example.edu" })).status, 202);
        assert.equal((await h.client().post("/api/auth/forgot-password", { email: w.student.user.email })).status, 202);
        for (const [event, entity] of [
            ["payment.captured", { payment: { entity: paid.payment } }],
            ["refund.processed", { refund: { entity: { id: "rfnd_none", payment_id: paid.payment.id, amount: paid.payment.amount, status: "processed" } } }],
        ]) {
            const raw = JSON.stringify({ event, payload: entity });
            const signature = crypto.createHmac("sha256", "mock-webhook-secret").update(raw).digest("hex");
            assert.equal((await h.client().request("POST", "/api/pay/webhook", raw, { "X-Razorpay-Signature": signature, "X-Razorpay-Event-Id": `scan-${event}` })).status, 200, event);
        }
        assert.equal((await w.student.get(`/api/pay/lookup/${paid.id}`)).status, 200);
        await jobs.sweep(); // runs every minute in production
        const stored = await mongoose.connection.db.collection("orders").findOne({ _id: new mongoose.Types.ObjectId(paid.id) });
        assert.equal((await w.staff.get(`/api/staff/orders?scope=history&q=${stored.code}`)).status, 200);
        assert.equal((await w.staff.get(`/api/staff/orders?q=${stored.code}`)).body.orders.length, 1);
        const admin = await h.as("admin");
        assert.equal((await admin.post("/api/admin/reconcile")).status, 200);
    } finally {
        await db.command({ profile: 0 });
    }
    const entries = await db.collection("system.profile")
        .find({ ts: { $gte: since }, ns: { $in: [`${db.databaseName}.users`, `${db.databaseName}.orders`] }, planSummary: { $exists: true } })
        .toArray();
    assert.ok(entries.length >= 8, `only ${entries.length} queries were profiled`);
    const wasteful = entries
        .filter((e) => e.planSummary.includes("COLLSCAN") || (e.docsExamined || 0) > 5 || (e.keysExamined || 0) > 5)
        .map((e) => `${e.ns.split(".")[1]} ${e.planSummary} examined ${e.docsExamined}: ${JSON.stringify(e.command.filter || e.command.query || e.command.q)}`);
    assert.deepEqual(wasteful, []);
});

test("cancelling returns only the stock that was actually taken", async () => {
    const w = await h.world();
    const other = await h.item({ name: "Tea" });
    await MenuItem.updateOne({ _id: w.food._id }, { "stock.MAIN": 10 });
    const placed = await h.placeOrder(w.student, { items: [[w.food, 2], [other, 3]], slotId: w.pickup._id });
    assert.equal(placed.status, 201);
    // Staff start counting the second item after the order was placed.
    assert.equal((await w.staff.patch(`/api/menu/${other._id}/stock`, { canteen: "MAIN", stock: 5 })).status, 200);
    assert.equal((await w.student.post(`/api/orders/${placed.body._id}/cancel`)).status, 200);
    assert.equal((await MenuItem.findById(w.food._id)).stock.MAIN, 10);
    assert.equal((await MenuItem.findById(other._id)).stock.MAIN, 5, "nothing was taken from it, so nothing returns");
});

test("reading the ordering settings never writes them", async () => {
    const w = await h.world();
    const read = async () => (await mongoose.connection.db.collection("settings").findOne({ _id: "GLOBAL" })).updatedAt?.getTime();
    await w.order(); // creates the settings document if it is missing
    const before = await read();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await w.order();
    assert.equal((await w.staff.get("/api/staff/settings")).status, 200);
    assert.equal((await h.client().get("/api/settings/ordering-status")).status, 200);
    assert.equal(await read(), before);
});

test("a code finds an order of any age; a name searches the last week or the chosen day", async () => {
    const w = await h.world();
    const old = await w.order();
    const monthAgo = new Date(Date.now() - 30 * 86400000);
    await mongoose.connection.db.collection("orders").updateOne({ _id: new mongoose.Types.ObjectId(old._id) }, { $set: { createdAt: monthAgo } });
    const recent = await w.order();
    const find = async (query) => (await w.staff.get(`/api/staff/orders?scope=all&${query}`)).body.orders.map((o) => o._id);
    const name = encodeURIComponent(w.student.user.name.slice(0, 7));
    assert.deepEqual(await find(`q=${old.code}`), [old._id]);
    assert.deepEqual(await find(`q=%23${old.code.toLowerCase()}`), [old._id]);
    assert.deepEqual(await find(`q=${name}`), [recent._id]);
    const date = new Date(monthAgo.getTime() + 19800000).toISOString().slice(0, 10); // IST
    assert.deepEqual(await find(`q=${name}&date=${date}`), [old._id]);

    // What the staff screen's History tab sends once that order is finished.
    await mongoose.connection.db.collection("orders").updateOne({ _id: new mongoose.Types.ObjectId(old._id) }, { $set: { status: "COMPLETED" } });
    const inHistory = async (query) => (await w.staff.get(`/api/staff/orders?scope=history&${query}`)).body.orders.map((o) => o._id);
    assert.deepEqual(await inHistory(`q=${old.code}`), [old._id]);
    assert.deepEqual(await inHistory(`date=${date}`), [old._id]);
    assert.deepEqual(await inHistory(`q=${name}&date=${date}`), [old._id]);

    // A name that happens to look like a code is still found by name.
    await mongoose.connection.db.collection("orders").updateOne({ _id: new mongoose.Types.ObjectId(recent._id) }, { $set: { studentName: "Facade Kumar" } });
    assert.deepEqual(await find("q=facade"), [recent._id]);
});

test("an order list reads about one page, however many orders exist", async () => {
    const w = await h.world();
    const mine = await w.order();
    const db = mongoose.connection.db;
    const template = await db.collection("orders").findOne({});
    const copy = (i, fields) => {
        const { _id, ...rest } = template;
        const at = new Date(Date.now() - (i + 1) * 60000);
        return { ...rest, createdAt: at, updatedAt: at, idempotencyKey: `bulk-${fields.status}-${i}-${fields.student}`, code: `B${i}`, ...fields };
    };
    const others = new mongoose.Types.ObjectId();
    await db.collection("orders").insertMany(Array.from({ length: 200 }, (_, i) => [
        copy(i, { student: others, status: "PENDING" }),
        copy(i, { student: others, status: "COMPLETED" }),
        copy(i, { student: w.student.user._id, status: "COMPLETED" }),
    ]).flat());

    const since = new Date();
    await db.command({ profile: 2 });
    try {
        for (const [client, url] of [
            [w.student, "/api/orders/my?scope=active&limit=5"],
            [w.student, "/api/orders/my?scope=history&limit=5"],
            [w.staff, "/api/staff/orders?scope=active&limit=5"],
            [w.staff, "/api/staff/orders?scope=history&limit=5"],
            [w.staff, "/api/staff/orders?scope=all&limit=5"],
            [w.staff, "/api/staff/orders?status=PENDING&canteen=MAIN&limit=5"],
        ]) assert.equal((await client.get(url)).status, 200, url);
        assert.equal((await w.student.get(`/api/orders/${mine._id}`)).status, 200);
    } finally {
        await db.command({ profile: 0 });
    }
    const entries = await db.collection("system.profile")
        .find({ ts: { $gte: since }, ns: `${db.databaseName}.orders`, planSummary: { $exists: true } }).toArray();
    assert.ok(entries.length >= 7, `only ${entries.length} queries were profiled`);
    // A page of five needs six rows; merging up to 14 canteen and status ranges may peek
    // once into each. Reading without a limit or a suitable index means hundreds.
    assert.deepEqual(entries.filter((e) => (e.docsExamined || 0) > 25 || (e.keysExamined || 0) > 50)
        .map((e) => `${e.planSummary.slice(0, 60)} keys ${e.keysExamined} docs ${e.docsExamined}`), []);
});
