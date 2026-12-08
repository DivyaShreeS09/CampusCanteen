// How the load test counts and what it checks. Kept apart from the traffic so that
// test/loadtest.test.js can show every check firing on data that is wrong.
const { canTransition, ACTIVE } = require("../../src/services/orderState");

const WINDOW_SECONDS = 300;
const MISSED_AFTER_MS = 10000; // a change this old should be on screen

/** Nearest rank: at least p% of the values are no larger than the result. */
const percentile = (sorted, p) => (sorted.length ? Math.round(sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]) : null);
const summarise = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return { count: sorted.length, p50: percentile(sorted, 50), p95: percentile(sorted, 95), p99: percentile(sorted, 99) };
};
const newestFirst = (orders) => orders.every((o, i) => !i || Date.parse(orders[i - 1].createdAt) >= Date.parse(o.createdAt));

const counters = () => ({
    total: 0,
    failed: 0,
    failures: {},
    rejected: {},
    shed: { critical: 0, normal: 0, background: 0 },
    times: new Map(), // endpoint -> durations of every request, however it ended
    answered: [], // durations of requests the server actually served
    windows: [], // per five minutes, to show whether a long run drifts
});

/**
 * One finished request. Failures are 5xx, 429, timeouts and network errors; other
 * 4xx answers are the application saying no and are listed separately. Refusals
 * are usually quick, so served requests are also timed on their own.
 */
function record(into, { name, method, headers = {}, status, code, ms, sinceStartMs }) {
    const failed = status === 0 || status >= 500 || status === 429;
    into.total += 1;
    if (!into.times.has(name)) into.times.set(name, []);
    into.times.get(name).push(ms);
    const part = Math.max(0, Math.floor(sinceStartMs / (WINDOW_SECONDS * 1000)));
    const slice = (into.windows[part] ||= { requests: 0, failed: 0, times: [], placed: 0 });
    slice.requests += 1;
    slice.times.push(ms);
    if (name === "place-order" && status === 201) slice.placed += 1;
    if (!failed) into.answered.push(ms);
    if (failed) {
        into.failed += 1;
        slice.failed += 1;
        const label = status ? `${status}${code ? ` ${code}` : ""}` : code;
        into.failures[label] = (into.failures[label] || 0) + 1;
        if (code === "OVERLOADED") into.shed[method !== "GET" ? "critical" : headers["If-None-Match"] || headers["X-Refresh"] ? "background" : "normal"] += 1;
    } else if (status >= 400) {
        const label = `${status} ${code}`;
        into.rejected[label] = (into.rejected[label] || 0) + 1;
    }
}

/** The requests that move an order or its money. */
const ORDERING = ["place-order", "staff-accept", "payment-start", "payment-verify", "webhook", "staff-status", "staff-handover", "complete"];

/**
 * Ordering requests split by when they started relative to [from, until]. As above,
 * served requests are timed apart from the ones that failed.
 */
function phases(samples, from, until) {
    const part = (list) => {
        const failed = list.filter((s) => s.status === 0 || s.status >= 500 || s.status === 429);
        const failures = {};
        for (const s of failed) {
            const label = s.status ? `${s.status}${s.code ? ` ${s.code}` : ""}` : s.code;
            failures[label] = (failures[label] || 0) + 1;
        }
        return { requests: list.length, failed: failed.length, failures, servedMs: summarise(list.filter((s) => !failed.includes(s)).map((s) => s.ms)) };
    };
    const ordering = samples.filter((s) => ORDERING.includes(s.name));
    return {
        before: part(ordering.filter((s) => s.at < from)),
        during: part(ordering.filter((s) => s.at >= from && s.at <= until)),
        after: part(ordering.filter((s) => s.at > until)),
    };
}

const PAID = ["PAID", "REFUND_PENDING", "REFUNDED"];
const sum = (values) => values.reduce((a, b) => a + b, 0);

/** Stored line items against what the student asked for and what the menu charges. */
function billingProblems(order, requested, prices) {
    const lines = order.items || [];
    const arithmetic = lines.some((l) => l.lineTotalPaise !== l.unitPricePaise * l.quantity) || order.totalPaise !== sum(lines.map((l) => l.lineTotalPaise));
    const price = lines.some((l) => prices.get(String(l.menuItem)) !== l.unitPricePaise);
    const asked = requested.get(order.idempotencyKey);
    const contents = !asked
        || asked.canteen !== order.canteen
        || JSON.stringify(asked.items.map((i) => `${i.menuItemId}x${i.quantity}`).sort()) !== JSON.stringify(lines.map((l) => `${l.menuItem}x${l.quantity}`).sort());
    return arithmetic || price || contents;
}

/** Stock gone from the shelf must equal what stored orders still hold. */
function stockMismatches(orders, stock) {
    if (!stock) return null;
    const held = new Map();
    for (const order of orders.filter((o) => o.stockReserved)) {
        for (const line of order.items.filter((l) => l.stockTaken)) {
            const key = `${line.menuItem}:${order.canteen}`;
            held.set(key, (held.get(key) || 0) + line.quantity);
        }
    }
    return sum(stock.items.map((item) => ["MAIN", "SCAS"].filter((c) => stock.initial - item.stock[c] !== (held.get(`${item._id}:${c}`) || 0)).length));
}

/**
 * Duplicates, lost or misapplied money, wrong bills, stock drift, leaks and
 * impossible histories: the database compared with what the clients saw.
 */
function integrity({ orders, seen, prices, stock = null, refundsFor = () => [] }) {
    const byId = new Map(orders.map((o) => [String(o._id), o]));
    const count = (predicate) => orders.filter(predicate).length;
    const perKey = new Map();
    const perSlot = new Map();
    for (const o of orders) {
        const key = `${o.student}:${o.idempotencyKey}`;
        perKey.set(key, (perKey.get(key) || 0) + 1);
        perSlot.set(String(o.slotId), (perSlot.get(String(o.slotId)) || 0) + 1);
    }
    const strangers = [...seen.seenByStudent.keys()].filter((key) => {
        const [orderId, studentId] = key.split(":");
        return String(byId.get(orderId)?.student) !== studentId;
    }).length;
    return {
        submissions: seen.attempted.size,
        ordersAcknowledged: seen.placed.size,
        ordersStored: orders.length,
        duplicateOrders: [...perKey.values()].filter((n) => n > 1).length + seen.mismatchedReplays,
        lostOrders: [...seen.placed.keys()].filter((id) => !byId.has(id)).length,
        lostAccepts: [...seen.accepted].filter((id) => !byId.get(id)?.acceptedAt).length,
        billingErrors: count((o) => billingProblems(o, seen.requested, prices)),
        moneyTaken: seen.captured.size,
        moneyNotRecorded: [...seen.captured].filter(([id, payment]) => byId.get(id)?.razorpayPaymentId !== payment || !PAID.includes(byId.get(id)?.paymentStatus)).length,
        paidWithoutMoney: count((o) => PAID.includes(o.paymentStatus) && seen.captured.get(String(o._id)) !== o.razorpayPaymentId),
        wrongAmounts: count((o) => (o.attempts || []).some((a) => a.status === "captured" && a.amountPaise !== o.totalPaise)),
        confirmedPaymentsLost: [...seen.paid].filter((id) => !PAID.includes(byId.get(id)?.paymentStatus)).length,
        doubleCaptures: count((o) => (o.attempts || []).filter((a) => a.status === "captured").length > 1),
        paymentsAppliedTwice: count((o) => (o.history || []).filter((h) => h.status === "PAYMENT_VERIFIED").length > 1),
        duplicateRefunds: count((o) => Boolean(o.razorpayPaymentId) && refundsFor(o.razorpayPaymentId).length > 1),
        wrongRefundAmounts: count((o) => Boolean(o.razorpayPaymentId) && refundsFor(o.razorpayPaymentId).some((r) => r.amount !== o.totalPaise)),
        stockMismatches: stockMismatches(orders, stock),
        flaggedForReview: count((o) => Boolean(o.reviewFlag)),
        illegalHistories: count((o) => (o.history || []).some((h, i, all) => i && !canTransition(all[i - 1].status, h.status))),
        decisionRaces: seen.races.decisions,
        racesWithTwoWinners: seen.races.bothWon,
        crossCanteenLeaks: seen.leaks.canteen,
        crossStudentLeaks: strangers,
        intrusionAttempts: seen.intrusions.attempts,
        intrusionsAllowed: seen.intrusions.allowed,
        unsortedLists: seen.unsorted,
        completed: count((o) => o.status === "COMPLETED"),
        cancelledByStudent: seen.cancelled.size,
        refundsConfirmed: seen.refunded.size,
        refundsLost: [...seen.refunded].filter((id) => byId.get(id)?.status !== "REFUNDED").length,
        expiredUnpaid: count((o) => o.status === "EXPIRED"),
        mostOrdersInOneSlot: Math.max(0, ...perSlot.values()),
    };
}

/** Every one of these must be zero for a run to count. */
const MUST_BE_ZERO = [
    "duplicateOrders", "lostOrders", "lostAccepts", "billingErrors", "moneyNotRecorded", "paidWithoutMoney", "wrongAmounts",
    "confirmedPaymentsLost", "doubleCaptures", "paymentsAppliedTwice", "duplicateRefunds", "wrongRefundAmounts", "stockMismatches",
    "illegalHistories", "racesWithTwoWinners", "crossCanteenLeaks", "crossStudentLeaks", "intrusionsAllowed", "unsortedLists",
    "refundsLost", "screensMissedAChange",
];
const violations = (state) => MUST_BE_ZERO.filter((name) => state[name]);

/**
 * Screens that differ from the database. A screen only "missed" a change if the
 * change was already MISSED_AFTER_MS old when the screen last looked or stopped.
 */
function staleScreens({ views, orders, screens, now }) {
    const byId = new Map(orders.map((o) => [String(o._id), o]));
    let total = 0;
    const missed = [];
    for (const [id, shown] of views) {
        const order = byId.get(id);
        const status = order && ACTIVE.includes(order.status) ? order.status : "FINISHED";
        if (shown === status) continue;
        total += 1;
        const screen = screens.get(id);
        const changedAt = order ? new Date(order.history?.at(-1)?.at || order.updatedAt).getTime() : 0;
        const lookedUntil = screen.stoppedAt || now;
        if (lookedUntil - changedAt > MISSED_AFTER_MS) {
            missed.push({ shown, stored: status, changeAgeMs: lookedUntil - changedAt, lastReadBeforeChangeMs: changedAt - screen.readAt, streamConnected: screen.connected, stopped: Boolean(screen.stoppedAt), ...(screen.refused ? { failedReadsSinceLastGoodOne: screen.refused } : {}),
                ...(screen.noticeAt ? { lastNoticeAfterChangeMs: screen.noticeAt - changedAt } : {}),
                ...(screen.askedAt ? { readWaitingForMs: lookedUntil - screen.askedAt } : {}),
                ...(screen.paying ? { stillPaying: true } : {}) });
        }
    }
    return { total, missed };
}

/**
 * What "sustainable" means here, decided before looking at any result: integrity
 * intact, under 0.5% errors, nobody gave up, quick answers and prompt updates.
 */
function verdict(result) {
    const delay = result.updateDelayMs;
    const reasons = [
        ...violations(result.integrity).map((name) => `integrity: ${name}`),
        ...(result.errorRatePercent >= 0.5 ? [`error rate ${result.errorRatePercent}%`] : []),
        ...(result.gaveUp.orders || result.gaveUp.payments ? ["people gave up"] : []),
        ...(result.servedLatencyMs.p95 >= 1000 ? [`p95 ${result.servedLatencyMs.p95} ms`] : []),
        ...(result.servedLatencyMs.p99 >= 2000 ? [`p99 ${result.servedLatencyMs.p99} ms`] : []),
        ...(delay.toStudent.p95 >= 2000 ? [`student update p95 ${delay.toStudent.p95} ms`] : []),
        ...(delay.newOrderToCounter.p95 >= 5000 ? [`counter update p95 ${delay.newOrderToCounter.p95} ms`] : []),
    ];
    return { sustainable: !reasons.length, reasons };
}

module.exports = { WINDOW_SECONDS, percentile, summarise, newestFirst, counters, record, phases, integrity, violations, staleScreens, verdict, MUST_BE_ZERO };
