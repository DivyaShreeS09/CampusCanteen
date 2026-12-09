const config = require("../config/env");
const Order = require("../models/Order");
const WebhookEvent = require("../models/WebhookEvent");
const payments = require("../services/payments");
const gateway = require("../services/razorpay.service");
const { forStudent } = require("../services/views");
const { own } = require("./order.controller");
const { HttpError, wrap, parse, z } = require("../lib/http");
const { sha256 } = require("../lib/security");
const logger = require("../lib/logger");

const reload = async (id) => forStudent(await Order.findById(id).select("+pickupCode").lean());

// Resolves a payment link (order id, or the token from older links) for its owner only.
exports.lookup = wrap(async (req, res) => {
    const ref = parse(z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, "Invalid payment link"), req.params.ref);
    const order = await Order.findOne({ student: req.user._id, $or: [{ paymentToken: ref }, ...(/^[a-f0-9]{24}$/i.test(ref) ? [{ _id: ref }] : [])] })
        .select("_id").lean();
    if (!order) throw new HttpError(404, "Order not found.", "NOT_FOUND");
    res.json({ orderId: String(order._id) });
});

exports.start = wrap(async (req, res) => {
    const order = await own(req);
    res.json(await payments.startPayment(order));
});

const verifySchema = z.strictObject({
    razorpayPaymentId: z.string().regex(/^pay_[A-Za-z0-9]+$/),
    razorpaySignature: z.string().regex(/^[a-f0-9]{64}$/),
});

// Called by the Checkout success handler; the webhook confirms independently.
exports.verify = wrap(async (req, res) => {
    const body = parse(verifySchema, req.body);
    const order = await own(req);
    const outcome = await payments.verifyCallback(order, body);
    if (outcome === "mismatch") throw new HttpError(409, "The payment did not match this order. Staff have been alerted.", "PAYMENT_MISMATCH");
    res.status(["pending", "verifying"].includes(outcome) ? 202 : 200).json({ outcome, order: await reload(order._id) });
});

// Recovery after a closed tab or dropped connection: ask the gateway directly.
exports.check = wrap(async (req, res) => {
    const order = await own(req);
    const outcome = order.razorpayOrderId ? await payments.reconcile(order._id) : "unchanged";
    res.json({ outcome, order: await reload(order._id) });
});

// Registered only when PAYMENT_PROVIDER=mock (never possible in production).
exports.mockPay = wrap(async (req, res) => {
    if (config.payments.provider !== "mock") throw new HttpError(404, "Not found.", "NOT_FOUND");
    const body = parse(z.strictObject({ fail: z.boolean().default(false), hold: z.boolean().default(false) }), req.body);
    const order = await own(req);
    if (!order.razorpayOrderId) throw new HttpError(409, "Start the payment first.", "INVALID_STATE");
    const { payment, signature } = gateway.getClient().simulatePayment(order.razorpayOrderId, body.fail ? { status: "failed" } : body.hold ? { status: "authorized" } : {});
    if (body.fail) await payments.applyPayment(order._id, payment, "mock");
    res.json({ razorpayPaymentId: payment.id, razorpaySignature: signature, failed: body.fail });
});

async function handleEvent(event) {
    const payment = event.payload?.payment?.entity;
    const refund = event.payload?.refund?.entity;

    if (["payment.captured", "payment.failed", "order.paid"].includes(event.event) && payment?.order_id) {
        const order = await Order.findOne({ razorpayOrderId: String(payment.order_id) }).select("_id").lean();
        if (!order) return logger.warn("webhook for unknown gateway order", { event: event.event });
        await payments.applyPayment(order._id, payment, `webhook:${event.event}`);
    } else if (["refund.processed", "refund.failed", "refund.created"].includes(event.event) && refund?.payment_id) {
        const order = await Order.findOne({ razorpayPaymentId: String(refund.payment_id) }).lean();
        if (!order) return;
        if (refund.amount !== payments.totalPaiseOf(order)) {
            // A partial refund made in the Razorpay dashboard needs a human.
            await Order.updateOne({ _id: order._id }, { $set: { reviewFlag: "PARTIAL_REFUND" } });
            return;
        }
        // A refund made directly in the dashboard still has to be reflected here.
        if (order.status !== "REFUND_PENDING") {
            if (order.status === "REFUNDED") return;
            await Order.updateOne({ _id: order._id }, { $set: { reviewFlag: "EXTERNAL_REFUND" } });
            return;
        }
        const status = event.event === "refund.processed" ? "processed" : event.event === "refund.failed" ? "failed" : refund.status;
        await payments.finishRefund(order._id, { ...refund, status });
    }
}

// POST /api/pay/webhook — Razorpay only. Signed over the raw bytes, processed at least once.
exports.webhook = wrap(async (req, res) => {
    if (!gateway.verifyWebhookSignature({ rawBody: req.rawBody, signature: req.headers["x-razorpay-signature"] })) {
        throw new HttpError(400, "Invalid webhook signature.", "BAD_SIGNATURE");
    }
    const eventId = String(req.headers["x-razorpay-event-id"] || sha256(req.rawBody)).slice(0, 100);
    if (await WebhookEvent.exists({ _id: eventId })) return res.json({ ok: true, alreadyProcessed: true });

    // Handlers are idempotent; the event is recorded only after success so failures are retried.
    await handleEvent(req.body || {});
    await WebhookEvent.updateOne({ _id: eventId }, { $setOnInsert: { event: String(req.body?.event), processedAt: new Date() } }, { upsert: true });
    res.json({ ok: true });
});
