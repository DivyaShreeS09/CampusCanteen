// The evidence tool for lost payment confirmations, against the mock gateway.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers");
const Order = require("../src/models/Order");
const jobs = require("../src/services/jobs");
const { audit, fetchPayments } = require("../scripts/payment-audit");

before(h.start);
after(h.stop);
beforeEach(h.reset);

const run = (payments) => audit({ payments, orders: Order.collection, since: new Date(0) });
const kinds = (result) => result.problems.map((p) => p.kind);

test("a captured payment whose confirmations were all lost is reported until it is recovered, once", async () => {
    const w = await h.world();
    const confirmed = await w.paid();
    const { id, session } = await w.awaitingPayment();
    const { payment } = w.pay(session.razorpayOrderId); // captured; no callback, no webhook
    const declined = w.pay(session.razorpayOrderId, { status: "failed" }).payment;
    const gatewayRecords = [confirmed.payment, payment, declined];

    const missing = await run(gatewayRecords);
    assert.deepEqual(kinds(missing), ["CAPTURED BUT NOT RECORDED"]);
    assert.equal(missing.problems[0].paymentId, payment.id);
    assert.equal(missing.recorded, 1);

    h.setTime("2030-01-07", 665 + 20); // past the payment window
    await jobs.sweep();
    await jobs.sweep();
    const recovered = await run(gatewayRecords);
    assert.deepEqual(recovered.problems, []);
    assert.equal(recovered.recorded, 2);
    const stored = await w.stored(id);
    assert.equal(stored.status, "PAYMENT_VERIFIED");
    assert.equal(stored.history.filter((entry) => entry.status === "PAYMENT_VERIFIED").length, 1);
});

// The two cancellation scenarios to repeat against the real gateway in test mode.
test("cancelling a paid but unrecorded order records the payment and is refused", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    const { payment } = w.pay(session.razorpayOrderId);
    const refused = await w.student.post(`/api/orders/${id}/cancel`);
    assert.equal(refused.status, 409);
    assert.equal((await w.stored(id)).status, "PAYMENT_VERIFIED");
    assert.deepEqual((await run([payment])).problems, []);
});

test("money arriving after a cancellation, with every notice lost, becomes a refund that is due", async () => {
    const w = await h.world();
    const { id, session } = await w.awaitingPayment();
    assert.equal((await w.student.post(`/api/orders/${id}/cancel`)).status, 200);
    const { payment } = w.pay(session.razorpayOrderId);
    assert.deepEqual(kinds(await run([payment])), ["CAPTURED BUT NOT RECORDED"]);
    await jobs.sweep();
    assert.equal((await w.stored(id)).status, "REFUND_PENDING");
    assert.deepEqual((await run([payment])).problems, []);
});

test("other disagreements are named, and payer details are never reported", async () => {
    const w = await h.world();
    const first = await w.paid();
    const stranger = { id: "pay_unknown", order_id: "order_unknown", status: "captured", amount: 100, email: "payer@example.org", contact: "+910000000000" };
    const result = await run([stranger, { ...first.payment, amount: 1, email: "payer@example.org" }]);
    assert.deepEqual(kinds(result).sort(), ["amount differs from the order", "captured with no matching order"]);
    assert.ok(!JSON.stringify(result).includes("payer@example.org") && !JSON.stringify(result).includes("+91"));

    // Marked paid here, but the gateway knows of no captured payment.
    assert.deepEqual(kinds(await run([])), ["marked paid but the gateway reports no captured payment"]);
});

test("every page of the gateway's list is read", async () => {
    const asked = [];
    const gateway = { payments: { all: async (query) => { asked.push(query.skip); return { items: new Array(query.skip < 200 ? 100 : 7).fill({}) }; } } };
    assert.equal((await fetchPayments(gateway, new Date())).length, 207);
    assert.deepEqual(asked, [0, 100, 200]);
});
