const config = require("../config/env");
const Order = require("../models/Order");
const payments = require("../services/payments");
const audit = require("../services/audit");
const { unchanged, sharedByVersion, canteenKeys } = require("../services/conditional");
const { ACTIVE, HISTORY, transition, tryTransition } = require("../services/orderState");
const { forStaff, forStaffDetail } = require("../services/views");
const { canteensOf, assertCanteen } = require("../middleware/auth.middleware");
const { HttpError, wrap, parse, z, canteen, idParam } = require("../lib/http");
const { page, after, encode, decode } = require("../lib/cursor");
const { clock, istParts, istToUtc } = require("../lib/time");
const { safeEqual } = require("../lib/security");

const PIN_ATTEMPTS = 5;
const ORDER_CODE = /^[0-9A-F]{6}$/;
const NAME_SEARCH_DAYS = 7;

/** Every staff query goes through this: other canteens' orders simply do not exist. */
const scoped = (req, extra = {}) => ({ canteen: { $in: canteensOf(req.user) }, ...extra });

async function findOrder(req) {
    const order = await Order.findOne(scoped(req, { _id: idParam(req) })).lean();
    if (!order) throw new HttpError(404, "Order not found.", "NOT_FOUND");
    return order;
}

const log = (req, action, order, meta) => audit.record(req, action, { target: order.code || order._id, canteen: order.canteen, meta });
const filterFor = (req) => scoped(req, { _id: idParam(req) });

const listSchema = z.strictObject({
    scope: z.enum(["active", "history", "all"]).default("active"),
    status: z.enum([...Order.STATUSES, "PAYMENT_FAILED"]).optional(),
    canteen: canteen.optional(),
    date: z.iso.date().optional(),
    slot: z.string().max(10).regex(/^\d{2}:\d{2} (AM|PM)$/).optional(),
    q: z.string().trim().max(40).optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(30),
});

/**
 * An order code is found by its index, however old. A name cannot be searched
 * through an index, so without a chosen date only recent orders are read:
 * otherwise one search walks every order the canteen has ever had.
 */
async function searchFor({ q, date }, filter) {
    const code = q.replace(/^#/, "").toUpperCase();
    if (ORDER_CODE.test(code) && (await Order.exists({ ...filter, $and: [...filter.$and, { code }] }))) return [{ code }];
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const name = { studentName: { $regex: `^${escaped}`, $options: "i" } };
    return date ? [name] : [name, { createdAt: { $gte: new Date(Date.now() - NAME_SEARCH_DAYS * 86400000) } }];
}

exports.listOrders = wrap(async (req, res) => {
    const query = parse(listSchema, req.query);
    const filter = scoped(req);
    if (query.canteen) {
        assertCanteen(req.user, query.canteen);
        filter.canteen = query.canteen;
    }
    if (query.status === "PAYMENT_FAILED") Object.assign(filter, { status: "ACCEPTED", paymentStatus: "FAILED" });
    else if (query.status) filter.status = query.status;
    else if (query.scope !== "all") filter.status = { $in: query.scope === "active" ? ACTIVE : HISTORY };
    if (query.slot) filter.slot = query.slot;

    const and = [after(query.cursor)];
    if (query.date) {
        const from = istToUtc(query.date, 0);
        and.push({ createdAt: { $gte: from, $lt: new Date(from.getTime() + 86400000) } });
    }
    filter.$and = and;
    if (query.q) and.push(...(await searchFor(query, filter)));

    const result = await page(Order.find(filter), query.limit);
    res.json({ orders: result.items.map(forStaff), nextCursor: result.nextCursor, serverTime: clock.now() });
});

// Incremental sync for live dashboards: only what changed since the last poll.
exports.changes = wrap(async (req, res) => {
    const query = parse(z.strictObject({ since: z.coerce.date(), cursor: z.string().max(200).optional() }), req.query);
    if (!query.cursor && unchanged(req, res, canteenKeys(canteensOf(req.user)))) return;
    const serverTime = new Date(); // compared with database timestamps
    // Re-read a few seconds of overlap so writes committed out of order are not missed.
    const since = new Date(Math.max(query.since.getTime() - 5000, serverTime.getTime() - 12 * 3600 * 1000));
    const position = query.cursor ? decode(query.cursor) : null;
    const filter = scoped(req, position
        ? { $or: [{ updatedAt: { $gt: position.at } }, { updatedAt: position.at, _id: { $gt: position.id } }] }
        : { updatedAt: { $gte: since } });
    const rows = await Order.find(filter).sort({ updatedAt: 1, _id: 1 }).limit(101).maxTimeMS(5000).lean();
    const items = rows.slice(0, 100);
    res.json({ orders: items.map(forStaff), nextCursor: rows.length > 100 ? encode(items[99], "updatedAt") : null, serverTime });
});

exports.summary = wrap(async (req, res) => {
    const keys = canteenKeys(canteensOf(req.user));
    if (unchanged(req, res, keys)) return;
    const rows = await sharedByVersion(req, "summary", keys, () => Order.aggregate([
        { $match: scoped(req, { status: { $in: ACTIVE } }) },
        { $group: { _id: { status: "$status", failed: { $eq: ["$paymentStatus", "FAILED"] } }, n: { $sum: 1 } } },
    ]));
    const counts = Object.fromEntries(ACTIVE.map((s) => [s, 0]));
    let paymentFailed = 0;
    for (const row of rows) {
        counts[row._id.status] += row.n;
        if (row._id.status === "ACCEPTED" && row._id.failed) paymentFailed += row.n;
    }
    res.json({ counts, paymentFailed });
});

// Workload visibility instead of capacity limits.
exports.demand = wrap(async (req, res) => {
    const query = parse(z.strictObject({ date: z.iso.date().optional() }), req.query);
    const date = query.date || istParts().date;
    const match = scoped(req, { pickupDate: date, status: { $in: ["PENDING", "ACCEPTED", "PAYMENT_VERIFIED", "PREPARING", "READY"] } });
    const [slots, items] = await Promise.all([
        Order.aggregate([
            { $match: match },
            { $group: { _id: { canteen: "$canteen", slot: "$slot", at: "$pickupAt", status: "$status" }, n: { $sum: 1 } } },
        ]),
        Order.aggregate([
            { $match: { ...match, status: { $in: ["PAYMENT_VERIFIED", "PREPARING"] } } },
            { $unwind: "$items" },
            { $group: { _id: { canteen: "$canteen", name: "$items.name" }, quantity: { $sum: "$items.quantity" } } },
            { $sort: { quantity: -1 } },
            { $limit: 50 },
        ]),
    ]);
    const table = new Map();
    for (const { _id, n } of slots) {
        const key = `${_id.canteen}|${_id.slot}`;
        const row = table.get(key) || { canteen: _id.canteen, slot: _id.slot, pickupAt: _id.at, total: 0, pending: 0, awaitingPayment: 0, toPrepare: 0, ready: 0 };
        const column = { PENDING: "pending", ACCEPTED: "awaitingPayment", PAYMENT_VERIFIED: "toPrepare", PREPARING: "toPrepare", READY: "ready" }[_id.status];
        row[column] += n;
        row.total += n;
        table.set(key, row);
    }
    res.json({
        date,
        slots: [...table.values()].sort((a, b) => new Date(a.pickupAt) - new Date(b.pickupAt) || a.canteen.localeCompare(b.canteen)),
        kitchen: items.map(({ _id, quantity }) => ({ canteen: _id.canteen, name: _id.name, quantity })),
    });
});

exports.getOrderById = wrap(async (req, res) => {
    if (unchanged(req, res, canteenKeys(canteensOf(req.user)))) return;
    res.json(forStaffDetail(await findOrder(req)));
});

exports.decision = wrap(async (req, res) => {
    const body = parse(z.strictObject({ decision: z.enum(["ACCEPT", "REJECT"]), reason: z.string().trim().max(200).optional() }), req.body);
    const accept = body.decision === "ACCEPT";
    const order = await transition(filterFor(req), accept ? "ACCEPTED" : "REJECTED", {
        from: ["PENDING"],
        actor: req.user,
        set: accept
            ? { paymentExpiresAt: new Date(clock.now().getTime() + config.payments.windowMinutes * 60000) }
            : { cancelReason: body.reason || "Rejected by canteen staff" },
        note: body.reason,
    });
    await log(req, accept ? "order.accepted" : "order.rejected", order, body.reason ? { reason: body.reason } : undefined);
    res.json(forStaffDetail(order));
});

// Kitchen progress. Preparation can only start from a verified payment.
exports.updateStatus = wrap(async (req, res) => {
    const body = parse(z.strictObject({ status: z.enum(["PREPARING", "READY"]) }), req.body);
    const order = await transition(filterFor(req), body.status, {
        from: body.status === "PREPARING" ? ["PAYMENT_VERIFIED"] : ["PREPARING"],
        actor: req.user,
    });
    await log(req, `order.${body.status.toLowerCase()}`, order);
    res.json(forStaffDetail(order));
});

// Physical handover: staff type the PIN the student shows.
exports.verifyPickup = wrap(async (req, res) => {
    const body = parse(z.strictObject({ code: z.string().regex(/^\d{6}$/, "Enter the 6-digit PIN") }), req.body);
    const filter = filterFor(req);
    const current = await Order.findOne(filter).select("+pickupCode").lean();
    if (!current) throw new HttpError(404, "Order not found.", "NOT_FOUND");
    if (["PICKUP_VERIFIED", "COMPLETED"].includes(current.status) && safeEqual(current.pickupCode, body.code)) {
        return res.json(forStaffDetail(current)); // repeated confirmation is harmless
    }
    if (current.status !== "READY") throw new HttpError(409, "This order is not ready for pickup.", "INVALID_STATE", { status: current.status });

    // Count the attempt before comparing, so parallel guesses cannot exceed the limit.
    const claimed = await Order.findOneAndUpdate(
        { ...filter, status: "READY", pickupAttempts: { $not: { $gte: PIN_ATTEMPTS } } },
        { $inc: { pickupAttempts: 1 } },
        { new: true }
    ).select("+pickupCode").lean();
    if (!claimed) throw new HttpError(423, "Too many wrong PINs. Ask the customer to generate a new PIN.", "PIN_LOCKED");
    if (!safeEqual(claimed.pickupCode, body.code)) {
        await log(req, "order.pickup_pin_rejected", claimed);
        throw new HttpError(400, "That PIN does not match this order.", "BAD_PIN");
    }
    const order = (await tryTransition(filter, "PICKUP_VERIFIED", { from: ["READY"], actor: req.user })) || (await Order.findOne(filter).lean());
    await log(req, "order.pickup_verified", order);
    res.json(forStaffDetail(order));
});

exports.cancel = wrap(async (req, res) => {
    const body = parse(z.strictObject({ reason: z.string().trim().min(3, "Give a reason").max(200) }), req.body);
    let current = await findOrder(req);
    if (current.status === "ACCEPTED" && current.razorpayOrderId) {
        await payments.reconcile(current._id).catch(() => {});
        current = await findOrder(req);
    }
    const paid = current.paymentStatus === "PAID";
    const to = current.status === "PENDING" ? "REJECTED" : paid ? "REFUND_PENDING" : "CANCELLED";
    const order = await transition(filterFor(req), to, {
        // Pin the source state so a concurrent payment cannot turn into an unrefunded cancel.
        from: [current.status],
        actor: req.user,
        set: { cancelReason: body.reason, ...(paid ? { paymentStatus: "REFUND_PENDING" } : {}) },
        note: body.reason,
    });
    await log(req, "order.cancelled", order, { reason: body.reason, refundRequired: paid });
    res.json(forStaffDetail(order));
});

exports.refund = wrap(async (req, res) => {
    const order = await findOrder(req);
    await log(req, "order.refund_requested", order, { amountPaise: payments.totalPaiseOf(order) });
    res.json(forStaffDetail(await payments.issueRefund(order, req.user)));
});

exports.reconcile = wrap(async (req, res) => {
    const order = await findOrder(req);
    const outcome = await payments.reconcile(order._id);
    await log(req, "order.reconciled", order, { outcome });
    res.json({ outcome, order: forStaffDetail(await findOrder(req)) });
});
