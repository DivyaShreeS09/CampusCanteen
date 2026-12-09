// Payment state is driven only by what the gateway itself reports. The browser
// callback, webhooks and reconciliation all funnel into applyPayment().
const config = require("../config/env");
const Order = require("../models/Order");
const gateway = require("./razorpay.service");
const { tryTransition } = require("./orderState");
const { HttpError } = require("../lib/http");
const { clock } = require("../lib/time");
const logger = require("../lib/logger");

const UNPAID = ["PENDING", "FAILED"];

const totalPaiseOf = (order) => order.totalPaise ?? Math.round(order.totalAmount * 100);

async function recordAttempt(orderId, payment, source) {
    await Order.updateOne(
        { _id: orderId, attempts: { $not: { $elemMatch: { paymentId: payment.id, status: payment.status } } } },
        {
            $push: {
                attempts: {
                    $each: [{ paymentId: payment.id, status: payment.status, amountPaise: payment.amount, method: payment.method, error: payment.error_description || undefined, source, at: clock.now() }],
                    $slice: -50,
                },
            },
        }
    );
}

/** Returns a short outcome string. Safe to call any number of times, in any order. */
async function applyPayment(orderId, payment, source) {
    const order = await Order.findById(orderId).lean();
    if (!order || !order.razorpayOrderId || payment.order_id !== order.razorpayOrderId) return "unrelated";
    await recordAttempt(order._id, payment, source);

    if (payment.status === "failed") {
        await Order.updateOne({ _id: order._id, "paymentClaim.paymentId": payment.id }, { $unset: { paymentClaim: 1 } });
        // A failed attempt never overrides a captured payment.
        await Order.updateOne({ _id: order._id, status: "ACCEPTED", paymentStatus: { $in: UNPAID } }, { $set: { paymentStatus: "FAILED" } });
        return "failed";
    }
    if (payment.status !== "captured") return "pending";

    if (payment.amount !== totalPaiseOf(order) || payment.currency !== "INR") {
        await Order.updateOne({ _id: order._id }, { $set: { reviewFlag: "AMOUNT_MISMATCH" } });
        logger.error("captured amount or currency mismatch", { order: String(order._id) });
        return "mismatch";
    }

    const paid = { razorpayPaymentId: payment.id, paymentMethod: payment.method || null };
    // Judged by when the money moved, not by when we happened to hear about it.
    const late = Boolean(order.paymentExpiresAt && payment.created_at && payment.created_at * 1000 > new Date(order.paymentExpiresAt).getTime() + 60000);

    for (let round = 0; round < 3; round++) {
        if (!late) {
            const verified = await tryTransition(
                { _id: order._id, paymentStatus: { $in: UNPAID } },
                "PAYMENT_VERIFIED",
                { from: ["ACCEPTED"], set: { ...paid, paymentStatus: "PAID" }, note: source }
            );
            if (verified) return "verified";
        }
        // Money arrived for an order that is cancelled, expired or rejected.
        const refundable = await tryTransition(
            { _id: order._id, razorpayPaymentId: null },
            "REFUND_PENDING",
            {
                from: late ? ["ACCEPTED", "CANCELLED", "EXPIRED", "REJECTED"] : ["CANCELLED", "EXPIRED", "REJECTED"],
                set: { ...paid, paymentStatus: "REFUND_PENDING", paidAt: clock.now() },
                note: "payment received after the order closed",
            }
        );
        if (refundable) return "late";

        const current = await Order.findById(order._id).lean();
        if (current.razorpayPaymentId === payment.id) return "duplicate";
        if (current.razorpayPaymentId) {
            await Order.updateOne({ _id: order._id }, { $addToSet: { extraCaptures: payment.id }, $set: { reviewFlag: "DUPLICATE_CAPTURE" } });
            return "extra";
        }
    }
    await Order.updateOne({ _id: order._id }, { $set: { reviewFlag: "UNAPPLIED_CAPTURE" } });
    return "unapplied";
}

const session = (order, razorpayOrderId) => ({
    keyId: config.payments.keyId,
    razorpayOrderId,
    amountPaise: totalPaiseOf(order),
    currency: "INR",
    expiresAt: order.paymentExpiresAt,
});

/** One gateway order per internal order, created on first use under a short lock. */
async function startPayment(order) {
    if (order.status !== "ACCEPTED") throw new HttpError(409, "This order is not awaiting payment.", "INVALID_STATE", { status: order.status });
    if (order.paymentExpiresAt && order.paymentExpiresAt <= clock.now()) {
        throw new HttpError(409, "The payment window for this order has expired.", "PAYMENT_EXPIRED");
    }
    if (order.razorpayOrderId) return session(order, order.razorpayOrderId);

    const claimed = await Order.findOneAndUpdate(
        { _id: order._id, status: "ACCEPTED", razorpayOrderId: null, $or: [{ gatewayLockAt: null }, { gatewayLockAt: { $lt: new Date(Date.now() - 30000) } }] },
        { $set: { gatewayLockAt: new Date() } },
        { new: true }
    ).lean();
    if (!claimed) {
        const fresh = await Order.findById(order._id).select("razorpayOrderId").lean();
        if (!fresh?.razorpayOrderId) throw new HttpError(409, "A payment session is already being prepared. Try again in a moment.", "PAYMENT_IN_PROGRESS");
        return session(order, fresh.razorpayOrderId);
    }
    try {
        const created = await gateway.createOrder({ amountPaise: totalPaiseOf(order), internalOrderId: order._id });
        // Only a saved gateway order is ever handed out: money paid into any other could
        // not be matched to this order. A request slow enough to have had its lock taken
        // over must not replace what is already saved.
        const saved =
            (await Order.findOneAndUpdate({ _id: order._id, razorpayOrderId: null }, { $set: { razorpayOrderId: created.id }, $unset: { gatewayLockAt: 1 } }, { new: true }).lean()) ||
            (await Order.findById(order._id).select("razorpayOrderId").lean());
        return session(order, saved.razorpayOrderId);
    } catch (err) {
        // Release our own lock only, never one a later request is holding.
        await Order.updateOne({ _id: order._id, gatewayLockAt: claimed.gatewayLockAt }, { $unset: { gatewayLockAt: 1 } });
        throw err;
    }
}

const gatewayFailed = (err) => err instanceof HttpError && err.code === "GATEWAY_ERROR";

/**
 * Fallback when the gateway will not show us the payment itself (for example "Access Denied"
 * on that one lookup). The order is still readable: it counts as paid only when Razorpay
 * reports it fully paid, in rupees, for exactly the amount we asked for. The payment id comes
 * from a callback whose signature was already checked against our own order. Returns null
 * when that cannot be established, and never marks anything paid on its own say-so.
 */
async function confirmViaOrder(order, paymentId, source) {
    let remote;
    try {
        remote = await gateway.fetchOrder(order.razorpayOrderId);
    } catch (err) {
        if (gatewayFailed(err)) return null;
        throw err;
    }
    const total = totalPaiseOf(order);
    if (!remote || remote.id !== order.razorpayOrderId || remote.status !== "paid" || remote.currency !== "INR" || remote.amount !== total || remote.amount_paid !== total) return null;
    // The money has moved by now; judging lateness by this moment errs towards a refund, never towards a free meal.
    const payment = { id: paymentId, order_id: remote.id, status: "captured", amount: remote.amount_paid, currency: remote.currency, created_at: Math.floor(clock.now().getTime() / 1000) };
    return applyPayment(order._id, payment, source);
}

/** Remembers a signature-checked payment id so the screen can say "confirming" instead of offering to pay again. */
const claimPayment = (order, paymentId) =>
    Order.updateOne(
        { _id: order._id, status: "ACCEPTED", paymentStatus: { $in: UNPAID }, "paymentClaim.paymentId": { $exists: false } },
        { $set: { paymentClaim: { paymentId, at: clock.now() } } }
    );

/** Checkout success callback: signature against OUR stored id, then ask the gateway. */
async function verifyCallback(order, { razorpayPaymentId, razorpaySignature }) {
    if (!order.razorpayOrderId) throw new HttpError(409, "No payment session exists for this order.", "INVALID_STATE");
    if (!gateway.verifyPaymentSignature({ razorpayOrderId: order.razorpayOrderId, razorpayPaymentId, razorpaySignature })) {
        throw new HttpError(400, "Payment signature verification failed.", "BAD_SIGNATURE");
    }
    let payment;
    try {
        payment = await gateway.fetchPayment(razorpayPaymentId);
    } catch (err) {
        if (!gatewayFailed(err)) throw err;
        logger.warn("payment lookup failed after a signed callback", { order: String(order._id), cause: err.cause });
        const outcome = await confirmViaOrder(order, razorpayPaymentId, "callback:order");
        if (outcome) return outcome;
        await claimPayment(order, razorpayPaymentId);
        return "verifying"; // the webhook or the next check settles it
    }
    return applyPayment(order._id, payment, "callback");
}

async function finishRefund(orderId, refund) {
    if (refund.status === "failed") {
        await Order.updateOne({ _id: orderId, status: "REFUND_PENDING" }, { $set: { "refund.status": "failed", "refund.id": refund.id, "refund.error": "Gateway reported the refund failed" } });
        return;
    }
    await Order.updateOne({ _id: orderId, status: "REFUND_PENDING" }, { $set: { "refund.id": refund.id, "refund.status": "processing" } });
    if (refund.status !== "processed") return;
    await tryTransition({ _id: orderId }, "REFUNDED", {
        set: { paymentStatus: "REFUNDED", "refund.status": "processed", "refund.id": refund.id, "refund.processedAt": clock.now() },
    });
}

async function issueRefund(order, actor) {
    if (order.status !== "REFUND_PENDING" || !order.razorpayPaymentId) throw new HttpError(409, "This order has no refund waiting.", "INVALID_STATE");
    const amountPaise = totalPaiseOf(order);
    // The claim stops two people refunding at once; a stale claim (crash) can be retaken.
    const claimed = await Order.findOneAndUpdate(
        {
            _id: order._id, status: "REFUND_PENDING",
            $or: [{ "refund.status": { $in: ["none", "failed", null] } }, { "refund.status": "processing", "refund.requestedAt": { $lt: new Date(Date.now() - 120000) } }],
        },
        { $set: { "refund.status": "processing", "refund.amountPaise": amountPaise, "refund.requestedBy": actor._id, "refund.requestedAt": new Date() }, $unset: { "refund.error": 1 } },
        { new: true }
    ).lean();
    if (!claimed) throw new HttpError(409, "A refund for this order is already in progress.", "REFUND_IN_PROGRESS");

    try {
        // A previous attempt may have succeeded even though we never heard back.
        const existing = (await gateway.fetchRefunds(order.razorpayPaymentId)).find((r) => r.status !== "failed" && r.amount === amountPaise);
        await finishRefund(order._id, existing || (await gateway.createRefund(order.razorpayPaymentId, amountPaise, order._id)));
    } catch (err) {
        await Order.updateOne({ _id: order._id }, { $set: { "refund.status": "failed", "refund.error": String(err.cause || err.message) } });
        throw err;
    }
    return Order.findById(order._id).lean();
}

/** Pull the truth from the gateway (covers closed browsers and lost webhooks). */
async function reconcile(orderId) {
    const order = await Order.findById(orderId).lean();
    if (!order) return "missing";
    let outcome = "unchanged";
    if (order.razorpayOrderId && UNPAID.includes(order.paymentStatus)) {
        let payments = null;
        try {
            payments = await gateway.fetchOrderPayments(order.razorpayOrderId);
        } catch (err) {
            if (!gatewayFailed(err)) throw err;
            // Only a payment id the browser already reported (signature-checked) can be settled without the listing.
            if (!order.paymentClaim?.paymentId) throw err;
            outcome = (await confirmViaOrder(order, order.paymentClaim.paymentId, "reconcile:order")) || "pending";
        }
        // Failures first so a capture always has the last word.
        for (const payment of (payments || []).sort((a, b) => (a.status === "captured") - (b.status === "captured"))) {
            outcome = await applyPayment(order._id, payment, "reconcile");
        }
    }
    if (order.status === "REFUND_PENDING" && order.razorpayPaymentId) {
        const refund = (await gateway.fetchRefunds(order.razorpayPaymentId)).find((r) => r.amount === totalPaiseOf(order));
        if (refund) {
            await finishRefund(order._id, refund);
            outcome = `refund_${refund.status}`;
        }
    }
    return outcome;
}

module.exports = { applyPayment, startPayment, verifyCallback, issueRefund, finishRefund, reconcile, totalPaiseOf };
