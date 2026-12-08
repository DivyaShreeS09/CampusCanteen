// Periodic housekeeping. Every step is idempotent, so restarts and several
// instances running at once are harmless.
const Order = require("../models/Order");
const payments = require("./payments");
const stock = require("./stock");
const { tryTransition } = require("./orderState");
const { clock } = require("../lib/time");
const logger = require("../lib/logger");

const BATCH = 100;
const HOUR = 3600 * 1000;
const ago = (ms) => new Date(clock.now().getTime() - ms);

async function each(query, step) {
    for (const order of await query.select("_id razorpayOrderId paymentExpiresAt").limit(BATCH).lean()) {
        await step(order).catch((err) => logger.warn("job step failed", { order: String(order._id), error: err.message }));
    }
}

// Where the next look at closed, unpaid orders starts, for each canteen. Asking about
// such an order does not change it, so without this the same first batch would be
// asked about every time and any order behind it never.
const resume = new Map();

async function recheckClosed(canteen) {
    const after = resume.get(canteen);
    const orders = await Order.find({
        canteen,
        updatedAt: { $gte: new Date(Date.now() - 2 * HOUR) },
        status: { $in: ["EXPIRED", "CANCELLED"] },
        razorpayOrderId: { $type: "string" },
        paymentStatus: { $in: ["PENDING", "FAILED"] },
        ...(after && { $or: [{ updatedAt: { $gt: after.updatedAt } }, { updatedAt: after.updatedAt, _id: { $gt: after._id } }] }),
    })
        .sort({ updatedAt: 1, _id: 1 })
        // Without the hint this walks every order ever cancelled or expired, once a minute.
        .hint({ canteen: 1, updatedAt: 1, _id: 1 })
        .select("_id updatedAt")
        .limit(BATCH)
        .lean();
    resume.set(canteen, orders.length === BATCH ? orders[orders.length - 1] : null);
    for (const order of orders) {
        await payments.reconcile(order._id).catch((err) => logger.warn("job step failed", { order: String(order._id), error: err.message }));
    }
}

async function sweep() {
    // 1. Unpaid orders past their payment window — check the gateway before expiring.
    await each(Order.find({ status: "ACCEPTED", paymentExpiresAt: { $lte: clock.now() } }).sort({ paymentExpiresAt: 1 }), async (order) => {
        if (order.razorpayOrderId) {
            try {
                await payments.reconcile(order._id);
            } catch (err) {
                // Gateway unreachable: wait, unless the order is a day overdue.
                if (order.paymentExpiresAt > ago(24 * HOUR)) throw err;
            }
        }
        await tryTransition({ _id: order._id }, "EXPIRED", { from: ["ACCEPTED"], note: "payment window elapsed" });
    });
    // 2. Orders nobody reviewed before their pickup time passed.
    await each(Order.find({ status: "PENDING", pickupAt: { $lte: ago(30 * 60000) } }), (order) =>
        tryTransition({ _id: order._id }, "EXPIRED", { from: ["PENDING"], note: "pickup time passed without review" }));
    // 3. Handover already verified but the student never tapped confirm.
    await each(Order.find({ status: "PICKUP_VERIFIED", pickupVerifiedAt: { $lte: ago(2 * HOUR) } }), (order) =>
        tryTransition({ _id: order._id }, "COMPLETED", { note: "auto-completed after verified handover" }));
    // 4. Stock left reserved by a crash between the status change and the release.
    // (A refund due on food that was never started also returns it.)
    await each(
        Order.find({
            stockReserved: true,
            $or: [{ status: { $in: ["REJECTED", "CANCELLED", "EXPIRED"] } }, { status: { $in: ["REFUND_PENDING", "REFUNDED"] }, preparingAt: null }],
        }),
        (order) => stock.release(order._id)
    );
    // 5. Late or lost confirmations for recently closed or refunding orders.
    await each(Order.find({ status: "REFUND_PENDING", "refund.status": "processing" }), (order) => payments.reconcile(order._id));
    for (const canteen of ["MAIN", "SCAS"]) await recheckClosed(canteen);
}

function start(intervalMs = 60000) {
    let timer = null;
    let stopped = false;
    let running = Promise.resolve();
    const schedule = () => {
        if (stopped) return;
        timer = setTimeout(() => {
            running = sweep().catch((err) => logger.error("sweep failed", { error: err.message })).finally(schedule);
        }, intervalMs * (0.85 + Math.random() * 0.3));
        timer.unref();
    };
    schedule();
    return async () => { stopped = true; clearTimeout(timer); await running; };
}

module.exports = { sweep, start };
