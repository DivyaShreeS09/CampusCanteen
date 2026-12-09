// Gateway adapter. The "mock" provider (tests, local development and load tests only —
// refused in production) behaves like Razorpay without ever touching the network.
const Razorpay = require("razorpay");
const config = require("../config/env");
const { clock } = require("../lib/time");
const { HttpError } = require("../lib/http");
const { hmac, safeEqual, randomToken } = require("../lib/security");

function createMockClient() {
    const orders = new Map();
    const payments = new Map();
    const refunds = new Map();
    const id = (prefix) => `${prefix}_mock${randomToken(9).replace(/[^A-Za-z0-9]/g, "x")}`;
    const mock = {
        down: false,
        /** Razorpay answering "Access Denied" to looking a payment up, while orders still work. */
        denyLookups: false,
        calls: { createOrder: 0, refund: 0 },
        _guard() { if (mock.down) throw new Error("gateway unavailable"); },
        _lookup() { mock._guard(); if (mock.denyLookups) throw Object.assign(new Error("Access Denied"), { error: { description: "Access Denied" } }); },
        orders: {
            async create(data) { mock._guard(); mock.calls.createOrder++; const order = { id: id("order"), status: "created", ...data }; orders.set(order.id, order); return order; },
            async fetch(orderId) {
                mock._guard();
                const order = orders.get(orderId);
                if (!order) throw new Error("order not found");
                const captured = [...payments.values()].filter((p) => p.order_id === orderId && p.status === "captured");
                const paid = captured.reduce((sum, p) => sum + p.amount, 0);
                return { ...order, status: paid >= order.amount ? "paid" : "created", amount_paid: paid, amount_due: Math.max(order.amount - paid, 0) };
            },
            async fetchPayments(orderId) { mock._lookup(); return { items: [...payments.values()].filter((p) => p.order_id === orderId) }; },
        },
        payments: {
            async fetch(paymentId) { mock._lookup(); const p = payments.get(paymentId); if (!p) throw new Error("payment not found"); return p; },
            async refund(paymentId, data) {
                mock._guard();
                mock.calls.refund++;
                const refund = { id: id("rfnd"), payment_id: paymentId, amount: data.amount, status: "processed" };
                refunds.set(refund.id, refund);
                return refund;
            },
            async fetchMultipleRefund(paymentId) { mock._lookup(); return { items: [...refunds.values()].filter((r) => r.payment_id === paymentId) }; },
        },
        /** Test control: the bank settles every payment that was only authorised. */
        captureAll() { for (const p of payments.values()) if (p.status === "authorized") p.status = "captured"; },
        /** What a customer paying in Checkout would produce. */
        simulatePayment(orderId, overrides = {}) {
            const order = orders.get(orderId);
            const payment = {
                id: id("pay"), order_id: orderId, amount: order?.amount, currency: "INR", status: "captured",
                method: "upi", created_at: Math.floor(clock.now().getTime() / 1000), ...overrides,
            };
            payments.set(payment.id, payment);
            return { payment, signature: hmac(config.payments.keySecret, `${orderId}|${payment.id}`) };
        },
    };
    return mock;
}

let client = null;
function getClient() {
    if (client) return client;
    if (config.payments.provider === "mock") return (client = createMockClient());
    if (!config.payments.keyId || !config.payments.keySecret) {
        throw new HttpError(503, "Payments are not configured on the server.", "PAYMENTS_UNAVAILABLE");
    }
    return (client = new Razorpay({ key_id: config.payments.keyId, key_secret: config.payments.keySecret }));
}

/** Bounded wait; only idempotent reads are retried. */
async function call(fn, { retry = false } = {}) {
    for (let attempt = 0; ; attempt++) {
        let timer;
        try {
            return await Promise.race([
                fn(getClient()),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("gateway timeout")), config.payments.timeoutMs); }),
            ]);
        } catch (err) {
            if (err instanceof HttpError) throw err;
            if (retry && attempt === 0) continue;
            const wrapped = new HttpError(502, "The payment gateway did not respond. Please try again.", "GATEWAY_ERROR");
            wrapped.cause = err?.error?.description || err?.message;
            throw wrapped;
        } finally {
            clearTimeout(timer);
        }
    }
}

const createOrder = ({ amountPaise, internalOrderId }) =>
    call((c) => c.orders.create({ amount: amountPaise, currency: "INR", receipt: String(internalOrderId), notes: { internalOrderId: String(internalOrderId) } }));
const fetchOrder = (orderId) => call((c) => c.orders.fetch(orderId), { retry: true });
const fetchPayment = (paymentId) => call((c) => c.payments.fetch(paymentId), { retry: true });
const fetchOrderPayments = (orderId) => call((c) => c.orders.fetchPayments(orderId), { retry: true }).then((r) => r.items || []);
const fetchRefunds = (paymentId) => call((c) => c.payments.fetchMultipleRefund(paymentId), { retry: true }).then((r) => r.items || []);
const createRefund = (paymentId, amountPaise, internalOrderId) =>
    call((c) => c.payments.refund(paymentId, { amount: amountPaise, notes: { internalOrderId: String(internalOrderId) } }));

const verifyPaymentSignature = ({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) =>
    Boolean(config.payments.keySecret) && safeEqual(hmac(config.payments.keySecret, `${razorpayOrderId}|${razorpayPaymentId}`), razorpaySignature);

const verifyWebhookSignature = ({ rawBody, signature }) =>
    Boolean(config.payments.webhookSecret && rawBody && signature) && safeEqual(hmac(config.payments.webhookSecret, rawBody), signature);

module.exports = { getClient, createOrder, fetchOrder, fetchPayment, fetchOrderPayments, fetchRefunds, createRefund, verifyPaymentSignature, verifyWebhookSignature };
