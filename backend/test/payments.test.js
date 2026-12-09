const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers");
const Order = require("../src/models/Order");
const jobs = require("../src/services/jobs");
const config = require("../src/config/env");
const { hmac, safeEqual } = require("../src/lib/security");

before(h.start);
after(h.stop);
beforeEach(h.reset);

const mock = () => h.gateway.getClient();

function webhook(event, entity, { id = h.key(), secret = config.payments.webhookSecret, kind = "payment" } = {}) {
    const raw = JSON.stringify({ event, payload: { [kind]: { entity } } });
    return h.client().request("POST", "/api/pay/webhook", raw, { "X-Razorpay-Signature": hmac(secret, raw), "X-Razorpay-Event-Id": id });
}

test("the gateway order uses the server amount and only one session exists", async () => {
    const w = await h.world();
    const placed = await w.order();
    assert.equal((await w.student.post(`/api/pay/orders/${placed._id}/start`)).status, 409, "not accepted yet");
    await w.accept(placed._id);
    const before = mock().calls.createOrder;
    const results = await Promise.all(Array.from({ length: 6 }, () => w.student.post(`/api/pay/orders/${placed._id}/start`)));
    const sessions = new Set(results.filter((r) => r.status === 200).map((r) => r.body.razorpayOrderId));
    assert.equal(sessions.size, 1);
    assert.equal(mock().calls.createOrder - before, 1);
    assert.equal(results.find((r) => r.status === 200).body.amountPaise, 16000);
});

test("staff can accept while the gateway is down; the student retries later", async () => {
    const w = await h.world();
    const placed = await w.order();
    mock().down = true;
    assert.equal((await w.accept(placed._id)).status, 200);
    assert.equal((await w.student.post(`/api/pay/orders/${placed._id}/start`)).status, 502);
    mock().down = false;
    assert.equal((await w.student.post(`/api/pay/orders/${placed._id}/start`)).status, 200);
});

test("signature, capture state, amount and currency are all required", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();

    const good = w.pay(session.razorpayOrderId, { status: "authorized" });
    const forged = await w.student.post(`/api/pay/orders/${id}/verify`, { razorpayPaymentId: good.payment.id, razorpaySignature: "0".repeat(64) });
    assert.equal(forged.body.code, "BAD_SIGNATURE");

    const authorised = await w.verify(id, good);
    assert.equal(authorised.status, 202);
    assert.equal(authorised.body.order.status, "ACCEPTED", "uncaptured money does not release food");

    for (const overrides of [{ amount: 100 }, { currency: "USD" }]) {
        assert.equal((await w.verify(id, w.pay(session.razorpayOrderId, overrides))).body.code, "PAYMENT_MISMATCH");
        assert.equal((await w.stored(id)).paymentStatus, "PENDING");
    }
    assert.equal((await w.stored(id)).reviewFlag, "AMOUNT_MISMATCH");

    // A signature for some other gateway order is useless here.
    const other = await w.awaitingPayment();
    assert.equal((await w.verify(id, w.pay(other.session.razorpayOrderId))).body.code, "BAD_SIGNATURE");

    const ok = await w.verify(id, w.pay(session.razorpayOrderId));
    assert.equal(ok.body.order.status, "PAYMENT_VERIFIED");
    assert.equal(ok.body.order.paymentStatus, "PAID");
    assert.equal(safeEqual("abc", "abcd"), false);
});

test("invalid webhook signatures are rejected without any change", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const { payment } = w.pay(session.razorpayOrderId);
    assert.equal((await webhook("payment.captured", payment, { secret: "wrong" })).status, 400);
    assert.equal((await h.client().request("POST", "/api/pay/webhook", "{}")).status, 400);
    assert.equal((await w.stored(id)).status, "ACCEPTED");
});

test("duplicate, concurrent and out-of-order webhooks settle on one correct state", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const failed = w.pay(session.razorpayOrderId, { status: "failed" }).payment;
    const captured = w.pay(session.razorpayOrderId).payment;

    const eventId = h.key();
    await Promise.all([
        webhook("payment.captured", captured, { id: eventId }),
        webhook("payment.captured", captured, { id: eventId }),
        webhook("order.paid", captured),
        w.verify(id, { payment: captured, signature: hmac(config.payments.keySecret, `${session.razorpayOrderId}|${captured.id}`) }),
    ]);
    assert.equal((await webhook("payment.captured", captured, { id: eventId })).body.alreadyProcessed, true);
    // The failure notification for an earlier attempt arrives late.
    await webhook("payment.failed", failed);

    const order = await w.stored(id);
    assert.equal(order.status, "PAYMENT_VERIFIED");
    assert.equal(order.paymentStatus, "PAID");
    assert.equal(order.history.filter((e) => e.status === "PAYMENT_VERIFIED").length, 1);
    assert.equal(order.attempts.filter((a) => a.paymentId === captured.id).length, 1);
    assert.equal(order.extraCaptures.length, 0);

    // A second, different capture is flagged for refund rather than lost.
    await webhook("payment.captured", w.pay(session.razorpayOrderId).payment);
    assert.equal((await w.stored(id)).reviewFlag, "DUPLICATE_CAPTURE");
});

test("a failed attempt followed by a successful one releases the order", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    await webhook("payment.failed", w.pay(session.razorpayOrderId, { status: "failed" }).payment);
    assert.equal((await w.stored(id)).paymentStatus, "FAILED");
    assert.equal((await w.staff.get("/api/staff/orders?status=PAYMENT_FAILED")).body.orders.length, 1);
    assert.equal((await w.student.post(`/api/pay/orders/${id}/start`)).body.razorpayOrderId, session.razorpayOrderId);
    await webhook("payment.captured", w.pay(session.razorpayOrderId).payment);
    const order = await w.stored(id);
    assert.equal(order.status, "PAYMENT_VERIFIED");
    assert.equal(order.attempts.length, 2);
});

test("money arriving after cancellation goes to the refund queue, never the kitchen", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    assert.equal((await w.student.post(`/api/orders/${id}/cancel`)).body.status, "CANCELLED");
    await webhook("payment.captured", w.pay(session.razorpayOrderId).payment);
    const order = await w.stored(id);
    assert.equal(order.status, "REFUND_PENDING");
    assert.equal(order.paymentStatus, "REFUND_PENDING");
    assert.equal((await w.staff.put(`/api/staff/orders/${id}/status`, { status: "PREPARING" })).status, 409);
});

test("cancelling just after paying is refused because the gateway is consulted first", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    w.pay(session.razorpayOrderId); // captured, but no callback or webhook yet
    assert.equal((await w.student.post(`/api/orders/${id}/cancel`)).status, 409);
    assert.equal((await w.stored(id)).status, "PAYMENT_VERIFIED");
});

test("unpaid orders expire; late payments are refundable and the session is dead", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    h.setTime("2030-01-07", 665 + config.payments.windowMinutes + 5);
    assert.equal((await w.student.post(`/api/pay/orders/${id}/start`)).body.code, "PAYMENT_EXPIRED");
    await jobs.sweep();
    assert.equal((await w.stored(id)).status, "EXPIRED");
    await webhook("payment.captured", w.pay(session.razorpayOrderId).payment);
    assert.equal((await w.stored(id)).status, "REFUND_PENDING");
});

test("closed browser and lost webhook are recovered by reconciliation before expiry", async () => {
    const w = await h.world();
    const first = await w.awaitingPayment();
    w.pay(first.session.razorpayOrderId);
    const recovered = await w.student.post(`/api/pay/orders/${first.id}/check`);
    assert.equal(recovered.body.order.status, "PAYMENT_VERIFIED");

    const second = await w.awaitingPayment();
    w.pay(second.session.razorpayOrderId);
    h.setTime("2030-01-07", 665 + config.payments.windowMinutes + 5);
    mock().down = true;
    await jobs.sweep();
    assert.equal((await w.stored(second.id)).status, "ACCEPTED", "never expire blindly while the gateway is unreachable");
    mock().down = false;
    // The payment was made inside the window even though we learn of it afterwards.
    await Order.updateOne({ _id: second.id }, { paymentExpiresAt: new Date(Date.parse("2030-01-07T05:35:00Z") + config.payments.windowMinutes * 60000) });
    await jobs.sweep();
    assert.equal((await w.stored(second.id)).status, "PAYMENT_VERIFIED");
});

test("refunds need permission, happen once, and are tracked", async () => {
    const w = await h.world();
    const { id } = await w.paid();
    const cancelled = await w.staff.post(`/api/staff/orders/${id}/cancel`, { reason: "Ran out of rice" });
    assert.equal(cancelled.body.status, "REFUND_PENDING");

    const clerk = await h.as("staff", { permissions: ["orders:manage"] });
    assert.equal((await clerk.post(`/api/staff/orders/${id}/refund`)).status, 403);

    const before = mock().calls.refund;
    const results = await Promise.all([w.staff.post(`/api/staff/orders/${id}/refund`), w.staff.post(`/api/staff/orders/${id}/refund`), w.staff.post(`/api/staff/orders/${id}/refund`)]);
    assert.equal(mock().calls.refund - before, 1, "money is returned exactly once");
    assert.ok(results.some((r) => r.status === 200));
    const order = await w.stored(id);
    assert.equal(order.status, "REFUNDED");
    assert.equal(order.paymentStatus, "REFUNDED");
    assert.ok(order.refund.id);
    assert.ok(order.refundedAt);
    const receipt = (await w.student.get(`/api/orders/${id}/receipt`)).body;
    assert.equal(receipt.refundId, order.refund.id);
});

test("a failed refund can be retried and a refund webhook finalises it", async () => {
    const w = await h.world();
    const { id, payment } = await w.paid();
    await w.staff.post(`/api/staff/orders/${id}/cancel`, { reason: "Closed early" });
    mock().down = true;
    assert.equal((await w.staff.post(`/api/staff/orders/${id}/refund`)).status, 502);
    assert.equal((await w.stored(id)).refund.status, "failed");
    mock().down = false;
    await webhook("refund.processed", { id: "rfnd_ext", payment_id: payment.id, amount: 16000 }, { kind: "refund" });
    assert.equal((await w.stored(id)).status, "REFUNDED");
});

test("payment links and receipts are private to the owner", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    await Order.updateOne({ _id: id }, { paymentToken: "legacytoken0123456789" });
    const other = await h.as("student");
    assert.equal((await w.student.get("/api/pay/lookup/legacytoken0123456789")).body.orderId, id);
    assert.equal((await other.get("/api/pay/lookup/legacytoken0123456789")).status, 404);
    assert.equal((await h.client().get(`/api/pay/lookup/${id}`)).status, 401);
    assert.equal((await other.post(`/api/pay/orders/${id}/start`)).status, 404);
    assert.equal((await w.student.get(`/api/orders/${id}/receipt`)).body.code, "NOT_PAID");
    await w.verify(id, w.pay(session.razorpayOrderId));
    assert.equal((await other.get(`/api/orders/${id}/receipt`)).status, 404);
    for (const gone of [`/api/pay/verify/legacytoken0123456789`, "/api/pay/verify-payment", `/api/orders/${id}/submit-payment`, `/api/staff/orders/${id}/confirm-payment`]) {
        const res = await w.student.request(gone.includes("verify/") ? "GET" : "POST", gone, gone.includes("verify/") ? undefined : {});
        assert.ok([403, 404].includes(res.status), gone);
    }
});

test("payment to pickup: a failure, duplicate callbacks and webhooks, then one handover", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();

    const declined = w.pay(session.razorpayOrderId, { status: "failed" });
    await webhook("payment.failed", declined.payment);
    assert.equal((await w.stored(id)).paymentStatus, "FAILED");

    const success = w.pay(session.razorpayOrderId);
    const eventId = h.key();
    const callbacks = await Promise.all([
        w.verify(id, success), w.verify(id, success), w.verify(id, success),
        webhook("payment.captured", success.payment, { id: eventId }),
        webhook("payment.captured", success.payment, { id: eventId }),
        webhook("order.paid", success.payment),
    ]);
    assert.deepEqual(callbacks.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
    await webhook("payment.failed", declined.payment); // late and out of order

    let order = await w.stored(id);
    assert.deepEqual([order.status, order.paymentStatus], ["PAYMENT_VERIFIED", "PAID"]);
    assert.equal(order.history.filter((e) => e.status === "PAYMENT_VERIFIED").length, 1);
    assert.equal(order.attempts.filter((a) => a.status === "captured").length, 1);
    assert.equal(order.reviewFlag, undefined);

    const status = (to) => w.staff.put(`/api/staff/orders/${id}/status`, { status: to });
    assert.equal((await status("PREPARING")).status, 200);
    assert.equal((await status("READY")).status, 200);
    const pin = order.pickupCode;
    const handover = (code) => w.staff.post(`/api/staff/orders/${id}/verify-pickup`, { code });
    assert.equal((await handover(pin === "000000" ? "111111" : "000000")).status, 400);
    assert.deepEqual((await Promise.all([handover(pin), handover(pin)])).map((r) => r.status), [200, 200]);
    const done = await Promise.all([w.student.post(`/api/orders/${id}/complete`), w.student.post(`/api/orders/${id}/complete`)]);
    assert.ok(done.some((r) => r.status === 200));

    order = await w.stored(id);
    assert.equal(order.status, "COMPLETED");
    assert.deepEqual(order.history.map((e) => e.status), ["PENDING", "ACCEPTED", "PAYMENT_VERIFIED", "PREPARING", "READY", "PICKUP_VERIFIED", "COMPLETED"]);
    assert.equal((await w.student.get(`/api/orders/${id}/receipt`)).body.transactionId, success.payment.id);
    assert.equal((await w.student.get("/api/orders/my?scope=history")).body.orders[0]._id, id);
});

test("a refund due on food never started returns its stock even if the server died first", async () => {
    const w = await h.world();
    const MenuItem = require("../src/models/MenuItem");
    await MenuItem.updateOne({ _id: w.food._id }, { "stock.MAIN": 10 });
    const stock = async () => (await MenuItem.findById(w.food._id)).stock.MAIN;
    const unstarted = await w.paid();
    const cooked = await w.paid();
    await w.staff.put(`/api/staff/orders/${cooked.id}/status`, { status: "PREPARING" });
    assert.equal(await stock(), 6);
    // As if the process stopped between recording the cancellation and returning the food.
    await Order.updateMany({ _id: { $in: [unstarted.id, cooked.id] } }, { $set: { status: "REFUND_PENDING", paymentStatus: "REFUND_PENDING" } });
    await jobs.sweep();
    await jobs.sweep();
    assert.equal(await stock(), 8, "only the order nobody had started goes back, once");
});

/** The mock gateway's next createOrder happens, but its answer is held back. */
function holdNextGatewayOrder() {
    const orders = mock().orders;
    const real = orders.create;
    let reached;
    let release;
    const waiting = new Promise((resolve) => { reached = resolve; });
    const released = new Promise((resolve) => { release = resolve; });
    orders.create = async (data) => {
        orders.create = real; // only this one is held
        const order = await real(data);
        reached();
        await released;
        return order;
    };
    return { waiting, release };
}

test("a payment session overtaken after 30 seconds never hands out an unsaved gateway order", async () => {
    const w = await h.world();
    const placed = await w.order();
    await w.accept(placed._id);
    const held = holdNextGatewayOrder();
    const slow = w.student.post(`/api/pay/orders/${placed._id}/start`);
    await held.waiting;
    // As if the first request had been stuck for over 30 seconds.
    await Order.updateOne({ _id: placed._id }, { gatewayLockAt: new Date(Date.now() - 31000) });
    const retry = await w.student.post(`/api/pay/orders/${placed._id}/start`);
    assert.equal(retry.status, 200);
    held.release();
    const first = await slow;
    const stored = (await w.stored(placed._id)).razorpayOrderId;
    assert.equal(retry.body.razorpayOrderId, stored, "what the student was given is what is saved");
    if (first.status === 200) assert.equal(first.body.razorpayOrderId, stored);

    // So money paid against the session the student was given is always recorded.
    await webhook("payment.captured", w.pay(retry.body.razorpayOrderId).payment);
    assert.equal((await w.stored(placed._id)).status, "PAYMENT_VERIFIED");
});

// The conditions of the unrecorded payment seen in the sign-in rush: money taken, no
// webhook, and every "check my payment" refused because the server was overloaded.
test("money taken while every check was refused as overloaded is recorded by the sweep", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const { payment } = w.pay(session.razorpayOrderId);
    const { maxInFlight } = config.limits;
    config.limits.maxInFlight = 0;
    try {
        for (let attempt = 0; attempt < 5; attempt++) {
            assert.equal((await w.student.post(`/api/pay/orders/${id}/check`)).body.code, "OVERLOADED");
        }
    } finally {
        config.limits.maxInFlight = maxInFlight;
    }
    await jobs.sweep(); // inside the payment window the sweep leaves it alone
    assert.equal((await w.stored(id)).paymentStatus, "PENDING");
    // Meanwhile the student cannot be given a second session to pay into.
    assert.equal((await w.student.post(`/api/pay/orders/${id}/start`)).body.razorpayOrderId, session.razorpayOrderId);

    h.setTime("2030-01-07", 665 + config.payments.windowMinutes + 5);
    await jobs.sweep();
    await jobs.sweep();
    const order = await w.stored(id);
    assert.equal(order.status, "PAYMENT_VERIFIED");
    assert.equal(order.paymentStatus, "PAID");
    assert.equal(order.razorpayPaymentId, payment.id);
    assert.equal(order.history.filter((e) => e.status === "PAYMENT_VERIFIED").length, 1);
    assert.equal(order.reviewFlag, undefined);
});

test("whatever mix of confirmations is lost, every capture ends up recorded exactly once", async () => {
    const w = await h.world();
    const cases = [];
    for (const paid of [true, false]) {
        for (const callback of paid ? [0, 1, 2] : [0]) {
            for (const hook of paid ? [0, 1, 2] : [0]) {
                for (const declinedFirst of [true, false]) cases.push({ paid, callback, hook, declinedFirst });
            }
        }
    }
    for (const c of cases) {
        Object.assign(c, await w.awaitingPayment());
        if (c.declinedFirst) await webhook("payment.failed", w.pay(c.session.razorpayOrderId, { status: "failed" }).payment);
        if (c.paid) c.result = w.pay(c.session.razorpayOrderId);
    }
    await Promise.all(cases.filter((c) => c.paid).flatMap((c) => [
        ...Array.from({ length: c.callback }, () => w.verify(c.id, c.result)),
        ...Array.from({ length: c.hook }, () => webhook("payment.captured", c.result.payment, { id: `evt_${c.result.payment.id}` })),
    ]));

    h.setTime("2030-01-07", 665 + config.payments.windowMinutes + 5);
    mock().down = true;
    await jobs.sweep(); // the gateway is unreachable when the window closes
    mock().down = false;
    await jobs.sweep();
    await jobs.sweep();

    for (const c of cases) {
        const order = await w.stored(c.id);
        const label = JSON.stringify({ paid: c.paid, callback: c.callback, hook: c.hook, declinedFirst: c.declinedFirst });
        assert.equal(order.status, c.paid ? "PAYMENT_VERIFIED" : "EXPIRED", label);
        assert.equal(order.razorpayPaymentId ?? null, c.paid ? c.result.payment.id : null, label);
        assert.equal(order.history.filter((e) => e.status === "PAYMENT_VERIFIED").length, c.paid ? 1 : 0, label);
        assert.equal(order.reviewFlag, undefined, label);
    }
});

test("a full batch of abandoned orders does not stop later ones being rechecked", async () => {
    const w = await h.world();
    const late = await w.awaitingPayment(); // in the MAIN canteen
    await w.student.post(`/api/orders/${late.id}/cancel`);
    assert.equal((await w.stored(late.id)).status, "CANCELLED");

    // More than one batch of other closed, unpaid orders, all changed before it.
    const template = await Order.collection.findOne({ _id: (await w.stored(late.id))._id });
    const now = Date.now();
    await Order.collection.insertMany(Array.from({ length: 150 }, (_, i) => ({
        ...template,
        _id: new Order()._id,
        code: `OLD${i}`,
        idempotencyKey: h.key(),
        razorpayOrderId: `order_abandoned${i}`,
        updatedAt: new Date(now - 60 * 60000 + i * 1000),
    })));
    w.pay(late.session.razorpayOrderId); // money arrives late and no webhook ever does
    await jobs.sweep();
    await jobs.sweep();
    assert.equal((await w.stored(late.id)).status, "REFUND_PENDING");
});

test("the payment window is five minutes from acceptance and the server enforces it", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const deadline = (await w.stored(id)).paymentExpiresAt.getTime();
    assert.equal(config.payments.windowMinutes, 5);
    assert.equal(new Date(session.expiresAt).getTime(), deadline);
    h.setTime("2030-01-07", 665 + 4);
    assert.equal((await w.student.post(`/api/pay/orders/${id}/start`)).status, 200);
    h.setTime("2030-01-07", 665 + 6);
    assert.equal((await w.student.post(`/api/pay/orders/${id}/start`)).body.code, "PAYMENT_EXPIRED");
});

test("money paid just before the deadline counts even if it is reported afterwards", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const { payment } = w.pay(session.razorpayOrderId);
    const deadline = (await w.stored(id)).paymentExpiresAt.getTime();
    h.setTime("2030-01-07", 665 + 6);
    await webhook("payment.captured", { ...payment, created_at: Math.floor(deadline / 1000) - 5 });
    assert.equal((await w.stored(id)).status, "PAYMENT_VERIFIED");
});

// ── Razorpay refusing to show a payment ("Access Denied" on that lookup only) ─────────────────

test("a signed callback is settled from the gateway order when the payment lookup is denied", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const result = w.pay(session.razorpayOrderId);
    mock().denyLookups = true;
    const res = await w.verify(id, result);
    mock().denyLookups = false;
    assert.equal(res.status, 200);
    assert.equal(res.body.order.status, "PAYMENT_VERIFIED");
    const order = await w.stored(id);
    assert.equal(order.razorpayPaymentId, result.payment.id);
    assert.equal(order.paymentStatus, "PAID");
    assert.equal(order.history.filter((e) => e.status === "PAYMENT_VERIFIED").length, 1);
    assert.equal(order.history.find((e) => e.status === "PAYMENT_VERIFIED").note, "callback:order");
    // The same callback again changes nothing.
    assert.equal((await w.verify(id, result)).status, 200);
    assert.equal((await w.stored(id)).history.filter((e) => e.status === "PAYMENT_VERIFIED").length, 1);
});

test("with the lookup denied and nothing confirmed, the order is not paid and the screen says it is confirming", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    mock().denyLookups = true;

    // Not captured, or captured for the wrong amount: the order stays unpaid however the browser insists.
    for (const overrides of [{ status: "authorized" }, { amount: 100 }]) {
        const res = await w.verify(id, w.pay(session.razorpayOrderId, overrides));
        assert.equal(res.status, 202, JSON.stringify(overrides));
        assert.equal(res.body.outcome, "verifying");
        assert.equal(res.body.order.status, "ACCEPTED");
        assert.equal(res.body.order.paymentStatus, "PENDING");
        assert.equal(res.body.order.paymentVerifying, true);
    }
    assert.equal((await w.stored(id)).razorpayPaymentId ?? null, null);
    const listed = (await w.student.get("/api/orders/my?scope=active")).body.orders.find((o) => o._id === id);
    assert.equal(listed.paymentVerifying, true, "the orders list also shows it");

    // A forged signature is refused outright and leaves no claim behind.
    const other = await w.awaitingPayment();
    const forged = await w.student.post(`/api/pay/orders/${other.id}/verify`, { razorpayPaymentId: "pay_forged123", razorpaySignature: "0".repeat(64) });
    assert.equal(forged.body.code, "BAD_SIGNATURE");
    assert.equal((await w.stored(other.id)).paymentClaim ?? null, null);
    mock().denyLookups = false;
});

test("a delayed or repeated webhook settles a payment the callback could not confirm, once", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const result = w.pay(session.razorpayOrderId, { status: "authorized" });
    mock().denyLookups = true;
    assert.equal((await w.verify(id, result)).body.outcome, "verifying");
    mock().denyLookups = false;

    // Razorpay's own signed notification carries the captured payment.
    const captured = { ...result.payment, status: "captured" };
    const sent = await Promise.all([1, 2, 3].map((n) => webhook("payment.captured", captured, { id: `evt_${n}` })));
    assert.ok(sent.every((r) => r.status === 200));
    await webhook("order.paid", captured, { id: "evt_4" });
    const order = await w.stored(id);
    assert.equal(order.status, "PAYMENT_VERIFIED");
    assert.equal(order.razorpayPaymentId, captured.id);
    assert.equal(order.history.filter((e) => e.status === "PAYMENT_VERIFIED").length, 1);
    assert.equal((await w.student.get(`/api/orders/${id}`)).body.paymentVerifying, false);
});

test("an unverified webhook, or one for the wrong amount, never marks an order paid while confirming", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const result = w.pay(session.razorpayOrderId, { status: "authorized" });
    mock().denyLookups = true;
    await w.verify(id, result);
    mock().denyLookups = false;
    assert.equal((await webhook("payment.captured", { ...result.payment, status: "captured" }, { secret: "wrong" })).status, 400);
    await webhook("payment.captured", { ...result.payment, status: "captured", amount: 100 }, { id: "evt_short" });
    assert.equal((await w.stored(id)).status, "ACCEPTED");
    assert.equal((await w.stored(id)).reviewFlag, "AMOUNT_MISMATCH");
});

test("checking again settles a claimed payment once the gateway order shows it paid; without a claim the denial is reported", async () => {
    const w = await h.world();
    const claimed = await w.awaitingPayment();
    const result = w.pay(claimed.session.razorpayOrderId, { status: "authorized" });
    mock().denyLookups = true;
    assert.equal((await w.verify(claimed.id, result)).body.outcome, "verifying");
    assert.equal((await w.student.post(`/api/pay/orders/${claimed.id}/check`)).body.order.status, "ACCEPTED", "not paid yet at the gateway");

    // The gateway later captures it; the lookup is still denied, the order read is not.
    result.payment.status = "captured";
    const check = await w.student.post(`/api/pay/orders/${claimed.id}/check`);
    assert.equal(check.body.order.status, "PAYMENT_VERIFIED");
    assert.equal((await w.stored(claimed.id)).razorpayPaymentId, result.payment.id);

    // Nothing was reported by the browser, so there is no payment id to settle: say so, change nothing.
    const silent = await w.awaitingPayment();
    w.pay(silent.session.razorpayOrderId);
    assert.equal((await w.student.post(`/api/pay/orders/${silent.id}/check`)).status, 502);
    assert.equal((await w.stored(silent.id)).status, "ACCEPTED");
    mock().denyLookups = false;
    assert.equal((await w.student.post(`/api/pay/orders/${silent.id}/check`)).body.order.status, "PAYMENT_VERIFIED");
});

test("a payment confirmed only after the window closed is refunded rather than served, and a brief gateway outage changes nothing", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const result = w.pay(session.razorpayOrderId, { status: "authorized" });
    mock().denyLookups = true;
    await w.verify(id, result);
    h.setTime("2030-01-07", 665 + config.payments.windowMinutes + 5);
    result.payment.status = "captured";
    mock().down = true;
    assert.equal((await w.student.post(`/api/pay/orders/${id}/check`)).body.order.paymentVerifying, true, "an outage is not an answer: still confirming");
    assert.equal((await w.stored(id)).status, "ACCEPTED");
    mock().down = false;
    await w.student.post(`/api/pay/orders/${id}/check`);
    mock().denyLookups = false;
    const order = await w.stored(id);
    assert.equal(order.status, "REFUND_PENDING", "late money is returned, not turned into an order");
    assert.equal(order.razorpayPaymentId, result.payment.id);
});
