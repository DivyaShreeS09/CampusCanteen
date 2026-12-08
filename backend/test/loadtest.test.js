// The load test's own counting and checking. A check that cannot fail proves
// nothing, so each one is shown to fire on data that is wrong in that way.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { percentile, summarise, counters, record, phases, integrity, violations, staleScreens, verdict, MUST_BE_ZERO } = require("../scripts/support/measure");

test("ordering requests are split around a rush, with failures kept out of the timings", () => {
    const sample = (at, extra) => ({ name: "place-order", at, ms: 50, status: 201, ...extra });
    const result = phases([
        sample(10), sample(100, { name: "webhook" }), sample(150, { status: 503, code: "OVERLOADED", ms: 1 }),
        sample(160, { name: "payment-start", status: 0, code: "TIMEOUT", ms: 10000 }), sample(170, { status: 409, code: "INVALID_STATE" }),
        sample(180, { name: "rush-login", ms: 9000 }), sample(180, { name: "menu" }), sample(900, { ms: 70 }),
    ], 100, 200);
    assert.deepEqual([result.before.requests, result.during.requests, result.after.requests], [1, 4, 1], "only ordering requests, edges count as during");
    assert.equal(result.during.failed, 2);
    assert.deepEqual(result.during.failures, { "503 OVERLOADED": 1, TIMEOUT: 1 });
    assert.deepEqual(result.during.servedMs, { count: 2, p50: 50, p95: 50, p99: 50 });
    assert.equal(result.after.servedMs.p95, 70);
});

test("percentiles use the nearest rank", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.deepEqual(summarise([...hundred].reverse()), { count: 100, p50: 50, p95: 95, p99: 99 });
    assert.equal(percentile([7], 99), 7);
    assert.equal(percentile([1, 2], 50), 1);
    assert.equal(percentile([], 50), null);
});

test("failures, refusals by the application and served latency are counted apart", () => {
    const c = counters();
    const at = (extra) => record(c, { name: "track", method: "GET", ms: 100, sinceStartMs: 0, ...extra });
    at({ status: 200 });
    at({ status: 304 });
    at({ status: 409, code: "INVALID_STATE", ms: 120 });
    at({ status: 503, code: "OVERLOADED", ms: 1, headers: { "If-None-Match": "x" } });
    at({ status: 503, code: "OVERLOADED", ms: 1, method: "POST" });
    at({ status: 429, code: "RATE_LIMITED", ms: 1 });
    at({ status: 0, code: "TIMEOUT", ms: 10000 });
    at({ status: 201, name: "place-order", method: "POST", sinceStartMs: 301000 });
    assert.equal(c.total, 8);
    assert.equal(c.failed, 4);
    assert.deepEqual(c.failures, { "503 OVERLOADED": 2, "429 RATE_LIMITED": 1, TIMEOUT: 1 });
    assert.deepEqual(c.rejected, { "409 INVALID_STATE": 1 });
    assert.deepEqual(c.shed, { critical: 1, normal: 0, background: 1 });
    assert.deepEqual(c.answered, [100, 100, 120, 100], "quick refusals and timeouts do not flatter or spoil served latency");
    assert.deepEqual(c.windows.map((w) => [w.requests, w.failed, w.placed]), [[7, 4, 0], [1, 0, 1]]);
});

const TEA = "tea";
/** One paid, completed order and one cancelled order, as clients would have seen them. */
function world() {
    const line = (quantity) => ({ menuItem: TEA, unitPricePaise: 1200, quantity, lineTotalPaise: 1200 * quantity, stockTaken: true });
    const history = (...statuses) => statuses.map((status) => ({ status, at: new Date(0) }));
    const orders = [
        {
            _id: "a", student: "s1", canteen: "MAIN", idempotencyKey: "k1", slotId: "noon", items: [line(2)], totalPaise: 2400,
            status: "COMPLETED", paymentStatus: "PAID", acceptedAt: new Date(0), razorpayPaymentId: "pay_1", stockReserved: true,
            attempts: [{ status: "captured", amountPaise: 2400 }],
            history: history("PENDING", "ACCEPTED", "PAYMENT_VERIFIED", "PREPARING", "READY", "PICKUP_VERIFIED", "COMPLETED"),
        },
        {
            _id: "b", student: "s2", canteen: "SCAS", idempotencyKey: "k2", slotId: "noon", items: [line(1)], totalPaise: 1200,
            status: "CANCELLED", paymentStatus: "PENDING", stockReserved: false, attempts: [], history: history("PENDING", "CANCELLED"),
        },
    ];
    const asked = (canteen, quantity) => ({ canteen, items: [{ menuItemId: TEA, quantity }] });
    const seen = {
        attempted: new Map([["k1", "s1"], ["k2", "s2"]]),
        requested: new Map([["k1", asked("MAIN", 2)], ["k2", asked("SCAS", 1)]]),
        placed: new Map([["a", 0], ["b", 0]]),
        accepted: new Set(["a"]),
        captured: new Map([["a", "pay_1"]]),
        paid: new Set(["a"]),
        refunded: new Set(),
        cancelled: new Set(["b"]),
        seenByStudent: new Map([["a:s1", true], ["b:s2", true]]),
        mismatchedReplays: 0,
        races: { decisions: 1, bothWon: 0 },
        leaks: { canteen: 0 },
        intrusions: { attempts: 3, allowed: 0 },
        unsorted: 0,
    };
    const stock = { initial: 100, items: [{ _id: TEA, stock: { MAIN: 98, SCAS: 100 } }] };
    return { orders, seen, prices: new Map([[TEA, 1200]]), stock, refundsFor: () => [] };
}

test("a correct run reports no violations", () => {
    const state = integrity(world());
    assert.deepEqual(violations({ ...state, screensMissedAChange: 0 }), []);
    assert.equal(state.mostOrdersInOneSlot, 2);
});

const damage = {
    duplicateOrders: (w) => w.orders.push({ ...w.orders[1], _id: "c" }),
    lostOrders: (w) => w.seen.placed.set("gone", 0),
    lostAccepts: (w) => { delete w.orders[0].acceptedAt; },
    billingErrors: (w) => { w.orders[1].totalPaise = 100; },
    moneyNotRecorded: (w) => w.seen.captured.set("b", "pay_2"),
    paidWithoutMoney: (w) => { Object.assign(w.orders[1], { paymentStatus: "PAID", razorpayPaymentId: "pay_x" }); },
    wrongAmounts: (w) => { w.orders[0].attempts[0].amountPaise = 1; },
    confirmedPaymentsLost: (w) => w.seen.paid.add("b"),
    doubleCaptures: (w) => w.orders[0].attempts.push({ status: "captured", amountPaise: 2400 }),
    paymentsAppliedTwice: (w) => w.orders[0].history.push({ status: "PAYMENT_VERIFIED" }),
    duplicateRefunds: (w) => { w.refundsFor = () => [{ amount: 2400 }, { amount: 2400 }]; },
    wrongRefundAmounts: (w) => { w.refundsFor = () => [{ amount: 1 }]; },
    stockMismatches: (w) => { w.stock.items[0].stock.SCAS = 101; },
    illegalHistories: (w) => { w.orders[1].history = [{ status: "PENDING" }, { status: "READY" }]; },
    racesWithTwoWinners: (w) => { w.seen.races.bothWon = 1; },
    crossCanteenLeaks: (w) => { w.seen.leaks.canteen = 1; },
    crossStudentLeaks: (w) => w.seen.seenByStudent.set("a:s2", true),
    intrusionsAllowed: (w) => { w.seen.intrusions.allowed = 1; },
    unsortedLists: (w) => { w.seen.unsorted = 1; },
    refundsLost: (w) => w.seen.refunded.add("b"),
};

test("every integrity check fires when its fault is present", () => {
    // screensMissedAChange is computed separately and tested below.
    assert.deepEqual([...Object.keys(damage), "screensMissedAChange"].sort(), [...MUST_BE_ZERO].sort());
    for (const [name, break_] of Object.entries(damage)) {
        const w = world();
        break_(w);
        assert.ok(violations(integrity(w)).includes(name), name);
    }
    // Wrong price and wrong contents are billing errors too, even if the sums agree.
    const price = world();
    price.prices.set(TEA, 1500);
    assert.equal(integrity(price).billingErrors, 2);
    const contents = world();
    contents.seen.requested.get("k1").items[0].quantity = 1;
    assert.equal(integrity(contents).billingErrors, 1);
});

test("a screen is only 'missed' when it had time to see the change", () => {
    const orders = [{ _id: "a", status: "READY", history: [{ status: "READY", at: new Date(100000) }] }];
    const check = (stoppedAt, shown = "PREPARING") => staleScreens({ views: [["a", shown]], orders, now: 200000, screens: new Map([["a", { stoppedAt, readAt: 0, connected: true }]]) });
    assert.deepEqual([check(105000).total, check(105000).missed.length], [1, 0], "closed moments after the change");
    assert.equal(check(150000).missed.length, 1);
    assert.equal(check(0).missed.length, 1, "still open long afterwards");
    assert.equal(check(0, "READY").total, 0);
});

test("the sustainability verdict fails on each of its criteria", () => {
    const good = () => ({
        integrity: { ...integrity(world()), screensMissedAChange: 0 },
        errorRatePercent: 0,
        gaveUp: { orders: 0, payments: 0 },
        servedLatencyMs: { p95: 200, p99: 400 },
        updateDelayMs: { toStudent: { p95: 300 }, newOrderToCounter: { p95: 1200 } },
    });
    assert.deepEqual(verdict(good()), { sustainable: true, reasons: [] });
    for (const spoil of [
        (r) => { r.integrity.lostOrders = 1; },
        (r) => { r.errorRatePercent = 0.5; },
        (r) => { r.gaveUp.payments = 1; },
        (r) => { r.servedLatencyMs.p95 = 1000; },
        (r) => { r.servedLatencyMs.p99 = 2000; },
        (r) => { r.updateDelayMs.toStudent.p95 = 2000; },
        (r) => { r.updateDelayMs.newOrderToCounter.p95 = 5000; },
    ]) {
        const result = good();
        spoil(result);
        assert.equal(verdict(result).sustainable, false, String(spoil));
    }
});
