// Two real `server.js` processes sharing one database and one mock gateway:
// consistency between them, races across them, and abrupt restarts.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers");
const { startGateway } = require("../scripts/support/gateway");
const { startInstance } = require("../scripts/support/instance");
const Order = require("../src/models/Order");
const MenuItem = require("../src/models/MenuItem");
const jobs = require("../src/services/jobs");
const { canTransition } = require("../src/services/orderState");
const { clock } = require("../src/lib/time");

const { eventually, listen } = h;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let gateway;
let a;
let b;

before(async () => {
    await h.start();
    gateway = await startGateway({ latencyMs: [2, 15] });
    process.env.TEST_GATEWAY_URL = gateway.url;
    require("../scripts/support/remote-gateway"); // so a sweep run here sees the same gateway
    const options = { mongoUri: h.replSet().getUri("canteen_test"), gatewayUrl: gateway.url, env: { JOBS_ENABLED: "false" } };
    [a, b] = await Promise.all([startInstance(options), startInstance(options)]);
});

after(async () => {
    await Promise.all([a?.kill(), b?.kill()]);
    await gateway?.close();
    await h.stop();
});

let food;
let slot;

beforeEach(async () => {
    await h.reset();
    clock.now = () => new Date(); // the server processes run on real time
    [food, slot] = await Promise.all([h.item(), h.slot(1439)]);
    await h.settings({ overrideMode: "OPEN" });
});

/** The same signed-in browser, talking to a particular server. */
const on = (client, instance) => h.client(instance.url, client.state);
const students = (count) => Promise.all(Array.from({ length: count }, () => h.as("student")));
const place = (who, options = {}) => h.placeOrder(who, { items: [[food, 1]], slotId: slot._id, ...options });
const stored = (id) => Order.findById(id).select("+pickupCode").lean();
const decide = (staff, id, decision = "ACCEPT") => staff.post(`/api/staff/orders/${id}/decision`, { decision });
const startPayment = (student, id) => student.post(`/api/pay/orders/${id}/start`);
const verify = (student, id, { payment, signature }) => student.post(`/api/pay/orders/${id}/verify`, { razorpayPaymentId: payment.id, razorpaySignature: signature });

function webhook(instance, payment, eventId) {
    const { body, headers } = gateway.webhook(payment, eventId);
    return h.client(instance.url).request("POST", "/api/pay/webhook", body, headers);
}

async function awaitingPayment(student, staff) {
    const placed = await place(student);
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    const id = placed.body._id;
    assert.equal((await decide(staff, id)).status, 200);
    const session = await startPayment(student, id);
    assert.equal(session.status, 200, JSON.stringify(session.body));
    return { id, razorpayOrderId: session.body.razorpayOrderId };
}

const legal = (order) => order.history.every((entry, i, all) => !i || canTransition(all[i - 1].status, entry.status));
const times = (order, status) => order.history.filter((entry) => entry.status === status).length;

test("a change made on one server reaches screens on another, and only the right ones", async () => {
    const [student, other] = await students(2);
    const main = await h.as("staff", { canteens: ["MAIN"] });
    const scas = await h.as("staff", { canteens: ["SCAS"] });
    const screens = await Promise.all([student, other, main, scas].map((c) => listen(on(c, b))));
    const [mine, theirs, mainCounter, scasCounter] = screens;
    await eventually(() => screens.every((s) => s.events.includes("ready")));

    const placed = await place(on(student, a));
    const id = placed.body._id;
    await eventually(() => mine.changes() > 0 && mainCounter.changes() > 0);

    const path = "/api/orders/my?scope=active";
    const fromA = (await on(student, a).get(path)).headers.get("etag");
    assert.equal((await on(student, b).get(path, { "If-None-Match": fromA })).status, 200, "one server's version means nothing to another");

    const seen = mine.changes();
    await decide(on(main, a), id);
    await eventually(() => mine.changes() > seen);
    const refreshed = await on(student, b).get(path, { "X-Refresh": "1" });
    assert.equal(refreshed.body.orders[0].status, "ACCEPTED");

    // Nothing about a MAIN order is visible or even signalled to anyone else.
    assert.deepEqual([theirs.changes(), scasCounter.changes()], [0, 0]);
    const outsider = on(scas, b);
    assert.deepEqual((await outsider.get("/api/staff/orders?scope=all")).body.orders, []);
    assert.deepEqual((await outsider.get(`/api/staff/orders/changes?since=${new Date(Date.now() - 60000).toISOString()}`)).body.orders, []);
    assert.ok(Object.values((await outsider.get("/api/staff/orders/summary")).body.counts).every((n) => n === 0));
    assert.deepEqual((await outsider.get("/api/staff/demand")).body.slots, []);
    assert.equal((await outsider.get(`/api/staff/orders/${id}`)).status, 404);
    assert.equal((await decide(outsider, id, "REJECT")).status, 404);
    assert.equal((await outsider.get("/api/staff/orders?canteen=MAIN")).status, 403);
    assert.equal((await on(other, b).get(`/api/orders/${id}`)).status, 404);
    assert.deepEqual((await on(other, b).get(path)).body.orders, []);
    screens.forEach((s) => s.close());
});

test("signing out or disabling an account on one server takes effect on the others", async () => {
    const admin = await h.as("admin");
    const staff = await h.as("staff");
    const student = await h.as("student");
    await sleep(300);
    for (const who of [staff, student]) {
        assert.ok((await on(who, b).get("/api/auth/me")).body.user); // now cached on B
    }
    const counter = await listen(on(staff, b));
    const phone = await listen(on(student, b));

    assert.equal((await on(admin, a).patch(`/api/admin/staff/${staff.user._id}`, { active: false })).status, 200);
    await eventually(() => counter.ended());
    await eventually(async () => (await on(staff, b).get("/api/staff/orders")).status === 401);

    const phoneCookie = student.state.cookie;
    await on(student, a).post("/api/auth/logout");
    await eventually(() => phone.ended());
    const replay = h.client(b.url, { cookie: phoneCookie, csrf: "" });
    await eventually(async () => (await replay.get("/api/orders/my")).status === 401);
});

test("closing a canteen or withdrawing an item on one server is enforced by the others at once", async () => {
    const staff = await h.as("staff");
    const [student] = await students(1);
    assert.equal((await h.client(b.url).get("/api/settings/ordering-status")).body.canteens.MAIN.open, true);
    assert.equal((await h.client(b.url).get("/api/menu?canteen=MAIN")).body.length, 1); // cached on B

    await on(staff, a).put("/api/staff/settings/ordering", { canteens: { MAIN: { mode: "CLOSED" } } });
    const refused = await place(on(student, b));
    assert.deepEqual([refused.status, refused.body.code], [403, "ORDERING_CLOSED"]);
    await on(staff, a).put("/api/staff/settings/ordering", { canteens: { MAIN: { mode: "AUTO" } } });

    await on(staff, a).patch(`/api/menu/${food._id}/availability`, { canteen: "MAIN", available: false });
    const gone = await place(on(student, b));
    assert.equal(gone.status, 409, JSON.stringify(gone.body));
    assert.equal(gone.body.code, "ITEM_UNAVAILABLE");
    // The other server's cached display catches up within its few seconds.
    await eventually(async () => (await h.client(b.url).get("/api/menu?canteen=MAIN")).body.length === 0, 8000);
});

test("the same submission sent to both servers creates one order, with no limit on the slot", async () => {
    const people = await students(60);
    const results = await Promise.all(people.map((student) => {
        const idempotencyKey = h.key();
        return Promise.all([a, b, a, b].map((server) => place(on(student, server), { idempotencyKey })));
    }));
    for (const copies of results) {
        assert.ok(copies.every((r) => r.status === 200 || r.status === 201), JSON.stringify(copies.map((r) => r.body)));
        assert.equal(new Set(copies.map((r) => r.body._id)).size, 1);
    }
    assert.equal(await Order.countDocuments(), 60);
    assert.equal(await Order.countDocuments({ slotId: slot._id }), 60);
});

test("simultaneous approvals and payment confirmations across servers settle exactly once", async () => {
    await MenuItem.updateOne({ _id: food._id }, { "stock.MAIN": 1000 });
    const people = await students(40);
    const [first, second] = await Promise.all([h.as("staff"), h.as("staff")]);
    const ids = (await Promise.all(people.map((s) => place(on(s, a))))).map((r) => r.body._id);

    // Two counters act on every order at the same moment, sometimes disagreeing.
    const decisions = await Promise.all(ids.map((id, i) => Promise.all([
        decide(on(first, a), id),
        decide(on(second, b), id, i % 4 === 0 ? "REJECT" : "ACCEPT"),
    ])));
    for (const pair of decisions) assert.deepEqual(pair.map((r) => r.status).sort(), [200, 409]);
    const after1 = await Promise.all(ids.map(stored));
    assert.ok(after1.every((o) => times(o, "ACCEPTED") + times(o, "REJECTED") === 1));
    const accepted = ids.map((id, i) => ({ id, student: people[i] })).filter((_, i) => after1[i].status === "ACCEPTED");

    const sessionsBefore = gateway.calls.createOrder;
    const opened = await Promise.all(accepted.map(({ id, student }) => Promise.all([startPayment(on(student, a), id), startPayment(on(student, b), id)])));
    assert.equal(gateway.calls.createOrder - sessionsBefore, accepted.length, "one gateway order each");
    for (const pair of opened) {
        assert.ok(pair.some((r) => r.status === 200));
        assert.ok(pair.every((r) => r.status === 200 || r.body.code === "PAYMENT_IN_PROGRESS"));
        assert.equal(new Set(pair.filter((r) => r.status === 200).map((r) => r.body.razorpayOrderId)).size, 1);
    }

    const answers = await Promise.all(accepted.map(({ id, student }, i) => {
        const paid = gateway.pay(opened[i].find((r) => r.status === 200).body.razorpayOrderId);
        return Promise.all([
            verify(on(student, a), id, paid),
            verify(on(student, b), id, paid),
            webhook(a, paid.payment),
            webhook(b, paid.payment),
            webhook(b, paid.payment, h.key()),
            on(second, b).post(`/api/staff/orders/${id}/reconcile`),
        ]);
    }));
    assert.ok(answers.flat().every((r) => r.status === 200), JSON.stringify(answers.flat().filter((r) => r.status !== 200).map((r) => r.body)));
    for (const { id } of accepted) {
        const order = await stored(id);
        assert.deepEqual([order.status, order.paymentStatus, times(order, "PAYMENT_VERIFIED")], ["PAYMENT_VERIFIED", "PAID", 1]);
        assert.equal(order.attempts.filter((x) => x.status === "captured").length, 1);
        assert.equal(order.reviewFlag, undefined);
        assert.ok(legal(order));
    }
    assert.equal((await MenuItem.findById(food._id)).stock.MAIN, 1000 - accepted.length, "rejected orders returned their food");
});

test("a counter cancelling while the payment lands never keeps money for a cancelled order", async () => {
    const people = await students(20);
    const staff = await h.as("staff");
    const orders = [];
    for (const student of people) orders.push(await awaitingPayment(on(student, a), on(staff, a)));

    await Promise.all(orders.map(async ({ id, razorpayOrderId }, i) => {
        const { payment } = gateway.pay(razorpayOrderId);
        const cancel = () => on(staff, a).post(`/api/staff/orders/${id}/cancel`, { reason: "Item ran out" });
        await Promise.all(i % 2 ? [cancel(), webhook(b, payment)] : [webhook(b, payment), cancel()]);
        const order = await stored(id);
        assert.ok(["REFUND_PENDING", "PAYMENT_VERIFIED"].includes(order.status), order.status);
        assert.equal(order.paymentStatus, order.status === "REFUND_PENDING" ? "REFUND_PENDING" : "PAID");
        assert.equal(order.razorpayPaymentId, payment.id);
        assert.ok(legal(order));
    }));
});

test("killing a server in the middle of orders, payments and a refund loses nothing", async () => {
    const people = await students(36);
    const staff = await h.as("staff");
    const counter = on(staff, a);
    const [lostWebhook, midVerify, midSession, midRefund, closedTab, windowOver, ...burst] = people;

    const paidWhileDown = await awaitingPayment(on(lostWebhook, a), counter);
    const verifying = await awaitingPayment(on(midVerify, a), counter);
    const forgotten = await awaitingPayment(on(closedTab, a), counter);
    const overdue = await awaitingPayment(on(windowOver, a), counter);
    const refunding = await awaitingPayment(on(midRefund, a), counter);
    const refundPayment = gateway.pay(refunding.razorpayOrderId);
    await verify(on(midRefund, a), refunding.id, refundPayment);
    await counter.post(`/api/staff/orders/${refunding.id}/cancel`, { reason: "Item ran out" });
    const opening = (await place(on(midSession, a))).body._id;
    await decide(counter, opening);

    const payments = {
        down: gateway.pay(paidWhileDown.razorpayOrderId),
        verifying: gateway.pay(verifying.razorpayOrderId),
        forgotten: gateway.pay(forgotten.razorpayOrderId),
        overdue: gateway.pay(overdue.razorpayOrderId),
    };
    const stream = await listen(on(closedTab, a));

    // Stop the server while three gateway calls and thirty submissions are in the air.
    const lost = (promise) => promise.then((r) => r.status, () => "no answer");
    const held = { verify: gateway.hold("payments.fetch"), session: gateway.hold("orders.create"), refund: gateway.hold("payments.refund") };
    const inFlight = [lost(verify(on(midVerify, a), verifying.id, payments.verifying))];
    await held.verify.reached;
    inFlight.push(lost(startPayment(on(midSession, a), opening)));
    await held.session.reached;
    inFlight.push(lost(counter.post(`/api/staff/orders/${refunding.id}/refund`)));
    await held.refund.reached;
    const keys = burst.map(() => h.key());
    const submissions = burst.map((s, i) => place(on(s, a), { idempotencyKey: keys[i] }).then((r) => r.body._id || null, () => null));
    await sleep(20);
    await a.kill();
    Object.values(held).forEach((hold) => hold.release());
    assert.deepEqual(await Promise.all(inFlight), ["no answer", "no answer", "no answer"]);
    const acknowledged = await Promise.all(submissions);
    await eventually(() => stream.ended());
    await assert.rejects(webhook(a, payments.down.payment), "nothing is listening");

    // The other server carries on.
    assert.equal((await on(lostWebhook, b).get(`/api/orders/${paidWhileDown.id}`)).body.status, "ACCEPTED");

    const startup = await a.start(); // sessions are in the database, so nobody has to sign in again
    assert.ok(startup.readyMs < startup.liveUpdatesMs, "requests are served without waiting for live updates");

    // Retried submissions: exactly one order per key, and acknowledged ones are still there.
    const retried = await Promise.all(burst.map((s, i) => place(on(s, a), { idempotencyKey: keys[i] })));
    assert.ok(retried.every((r) => r.status === 200 || r.status === 201));
    retried.forEach((r, i) => acknowledged[i] && assert.equal(r.body._id, acknowledged[i]));
    assert.equal(await Order.countDocuments({ idempotencyKey: { $in: keys } }), keys.length);

    // The gateway redelivers the webhook it could not deliver.
    assert.equal((await webhook(a, payments.down.payment)).status, 200);
    // The student's page retries the confirmation that got no answer.
    assert.equal((await verify(on(midVerify, a), verifying.id, payments.verifying)).status, 200);
    // Neither callback nor webhook: reopening the payment page asks the gateway.
    assert.equal((await on(closedTab, a).post(`/api/pay/orders/${forgotten.id}/check`)).status, 200);
    // Nobody comes back at all: the sweep asks before expiring.
    await Order.updateOne({ _id: overdue.id }, { $set: { paymentExpiresAt: new Date() } });
    // The dead server still holds the lock on the payment session for half a minute.
    const locked = await startPayment(on(midSession, a), opening);
    assert.deepEqual([locked.status, locked.body.code], [409, "PAYMENT_IN_PROGRESS"]);
    await Order.updateOne({ _id: opening }, { $set: { gatewayLockAt: new Date(Date.now() - 31000) } });
    const session = await startPayment(on(midSession, a), opening);
    assert.equal(session.status, 200);
    assert.equal((await stored(opening)).razorpayOrderId, session.body.razorpayOrderId);
    await jobs.sweep();

    for (const { id } of [paidWhileDown, verifying, forgotten, overdue]) {
        const order = await stored(id);
        assert.deepEqual([order.status, order.paymentStatus, times(order, "PAYMENT_VERIFIED")], ["PAYMENT_VERIFIED", "PAID", 1]);
        assert.ok(legal(order));
    }
    const refunded = await stored(refunding.id);
    assert.deepEqual([refunded.status, refunded.paymentStatus], ["REFUNDED", "REFUNDED"]);
    assert.equal(gateway.refundsFor(refundPayment.payment.id).length, 1, "the money went back once");

    const again = await listen(on(closedTab, a));
    assert.equal(again.res.status, 200);
    again.close();
});

test("history is newest first and pages stably across servers while orders keep arriving", async () => {
    const [student] = await students(1);
    const staff = await h.as("staff");
    const finished = async () => {
        const id = (await place(on(student, a))).body._id;
        await on(student, b).post(`/api/orders/${id}/cancel`);
        return id;
    };
    const original = [];
    for (let i = 0; i < 23; i++) original.push(await finished());

    async function walk(client, path) {
        const rows = [];
        let cursor = "";
        for (let pages = 0; ; pages++) {
            const res = await on(client, pages % 2 ? b : a).get(`${path}${cursor}`);
            rows.push(...res.body.orders);
            if (!res.body.nextCursor) return rows;
            cursor = `&cursor=${encodeURIComponent(res.body.nextCursor)}`;
            await finished(); // new history appears at the top while paging
        }
    }
    for (const [client, path] of [[student, "/api/orders/my?scope=history&limit=4"], [staff, "/api/staff/orders?scope=history&limit=4"]]) {
        const rows = await walk(client, path);
        const ids = rows.map((o) => o._id);
        assert.equal(new Set(ids).size, ids.length, "no duplicates");
        assert.ok(original.every((id) => ids.includes(id)), "nothing skipped");
        const when = rows.map((o) => Date.parse(o.createdAt));
        assert.deepEqual(when, [...when].sort((x, y) => y - x), "newest first");
    }
});
