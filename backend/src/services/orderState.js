// The only place order status changes. Every change is a conditional atomic update,
// so concurrent actors cannot both win and stages cannot be skipped.
const Order = require("../models/Order");
const stock = require("./stock");
const logger = require("../lib/logger");
const { HttpError } = require("../lib/http");
const { clock } = require("../lib/time");
const { randomDigits } = require("../lib/security");

const TRANSITIONS = {
    PENDING: ["ACCEPTED", "REJECTED", "CANCELLED", "EXPIRED"],
    ACCEPTED: ["PAYMENT_VERIFIED", "CANCELLED", "EXPIRED", "REFUND_PENDING"],
    PAYMENT_VERIFIED: ["PREPARING", "REFUND_PENDING"],
    PREPARING: ["READY", "REFUND_PENDING"],
    READY: ["PICKUP_VERIFIED", "REFUND_PENDING"],
    PICKUP_VERIFIED: ["COMPLETED"],
    COMPLETED: [],
    // These three are left again only if money arrives after the order ended.
    REJECTED: ["REFUND_PENDING"],
    CANCELLED: ["REFUND_PENDING"],
    EXPIRED: ["REFUND_PENDING"],
    REFUND_PENDING: ["REFUNDED"],
    REFUNDED: [],
};

const ACTIVE = ["PENDING", "ACCEPTED", "PAYMENT_VERIFIED", "PREPARING", "READY", "PICKUP_VERIFIED", "REFUND_PENDING"];
const HISTORY = ["COMPLETED", "REJECTED", "CANCELLED", "EXPIRED", "REFUNDED"];

const TIMESTAMP = {
    ACCEPTED: "acceptedAt", PAYMENT_VERIFIED: "paidAt", PREPARING: "preparingAt", READY: "readyAt",
    PICKUP_VERIFIED: "pickupVerifiedAt", COMPLETED: "completedAt", REJECTED: "rejectedAt",
    CANCELLED: "cancelledAt", EXPIRED: "expiredAt", REFUNDED: "refundedAt",
};

const canTransition = (from, to) => Boolean(TRANSITIONS[from]?.includes(to));

/**
 * Move one order to `to` if it currently matches `filter` and is in an allowed source
 * state. Returns the updated order, or null when another change got there first.
 */
async function tryTransition(filter, to, { from, set = {}, actor, note } = {}) {
    const allowed = (from || Object.keys(TRANSITIONS)).filter((s) => canTransition(s, to));
    if (!allowed.length) return null;
    const now = clock.now();
    const update = {
        $set: { status: to, ...(TIMESTAMP[to] ? { [TIMESTAMP[to]]: now } : {}), ...set },
        $push: { history: { status: to, at: now, by: actor?._id, role: actor?.role || "system", note } },
    };
    if (to === "PAYMENT_VERIFIED") Object.assign(update.$set, { pickupCode: randomDigits(6), pickupAttempts: 0 });

    const before = await Order.findOneAndUpdate({ ...filter, status: { $in: allowed } }, update, { new: false }).lean();
    if (!before) return null;

    // Food that was never cooked goes back into stock. The sweeper retries failures.
    const releasable = ["REJECTED", "CANCELLED", "EXPIRED"].includes(to) || (to === "REFUND_PENDING" && ["PAYMENT_VERIFIED", "ACCEPTED"].includes(before.status));
    if (before.stockReserved && releasable) {
        await stock.release(before._id).catch((err) => logger.error("stock release failed", { order: String(before._id), error: err.message }));
    }
    return Order.findById(before._id).select("+pickupCode").lean();
}

/** As tryTransition, but explains the failure with an HTTP error. */
async function transition(filter, to, options) {
    const order = await tryTransition(filter, to, options);
    if (order) return order;
    const current = await Order.findOne(filter).select("status").lean();
    if (!current) throw new HttpError(404, "Order not found", "NOT_FOUND");
    throw new HttpError(409, `This order is ${current.status.replace(/_/g, " ").toLowerCase()}; that action is no longer possible.`, "INVALID_STATE", { status: current.status });
}

module.exports = { TRANSITIONS, ACTIVE, HISTORY, canTransition, tryTransition, transition };
