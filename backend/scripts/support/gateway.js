// A stand-in payment gateway on a local port, so that several server processes
// (and restarted ones) see the same gateway state, as they would with Razorpay.
// Test tooling only: nothing here contacts a real provider.
const crypto = require("crypto");
const http = require("http");

const KEY_SECRET = "mock-key-secret";
const WEBHOOK_SECRET = "mock-webhook-secret";
const hmac = (secret, value) => crypto.createHmac("sha256", secret).update(value).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const id = (prefix) => `${prefix}_mock${crypto.randomBytes(9).toString("hex")}`;

/** `latencyMs` imitates the network round trip to a real gateway. */
async function startGateway({ latencyMs = [0, 0] } = {}) {
    const orders = new Map();
    const byOrder = new Map(); // gateway order id -> payments
    const payments = new Map();
    const refunds = new Map(); // payment id -> refunds
    const calls = { createOrder: 0, refund: 0 };
    const holds = new Map(); // operation -> { reached, release }

    const operations = {
        "orders.create": (data) => {
            calls.createOrder += 1;
            const order = { id: id("order"), status: "created", ...data };
            orders.set(order.id, order);
            return order;
        },
        "orders.fetchPayments": (orderId) => ({ items: byOrder.get(orderId) || [] }),
        "payments.fetch": (paymentId) => payments.get(paymentId) || null,
        "payments.refund": (paymentId, data) => {
            calls.refund += 1;
            const refund = { id: id("rfnd"), payment_id: paymentId, amount: data.amount, status: "processed" };
            refunds.set(paymentId, [...(refunds.get(paymentId) || []), refund]);
            return refund;
        },
        "payments.fetchMultipleRefund": (paymentId) => ({ items: refunds.get(paymentId) || [] }),
    };

    const server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => { raw += chunk; });
        req.on("error", () => {});
        req.on("end", async () => {
            const name = req.url.slice(1);
            if (!operations[name]) return res.writeHead(404).end();
            await sleep(latencyMs[0] + Math.random() * (latencyMs[1] - latencyMs[0]));
            // The work happens at the gateway even if the caller dies before the answer.
            const result = operations[name](...JSON.parse(raw || "[]"));
            const hold = holds.get(name);
            if (hold) {
                holds.delete(name);
                hold.reached();
                await hold.released;
            }
            if (res.destroyed) return;
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
        });
    });
    server.keepAliveTimeout = 65000;
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    return {
        url: `http://127.0.0.1:${server.address().port}`,
        calls,
        refundsFor: (paymentId) => refunds.get(paymentId) || [],
        paymentsFor: (orderId) => byOrder.get(orderId) || [],
        /** What a customer paying in Checkout would produce. */
        pay(orderId, overrides = {}) {
            const payment = {
                id: id("pay"), order_id: orderId, amount: orders.get(orderId)?.amount, currency: "INR",
                status: "captured", method: "upi", created_at: Math.floor(Date.now() / 1000), ...overrides,
            };
            payments.set(payment.id, payment);
            if (!byOrder.has(orderId)) byOrder.set(orderId, []);
            byOrder.get(orderId).push(payment);
            return { payment, signature: hmac(KEY_SECRET, `${orderId}|${payment.id}`) };
        },
        /** The signed request the gateway would send to the webhook. */
        webhook(payment, eventId = `evt_${payment.id}`) {
            const body = JSON.stringify({ event: `payment.${payment.status}`, payload: { payment: { entity: payment } } });
            return { body, headers: { "Content-Type": "application/json", "X-Razorpay-Signature": hmac(WEBHOOK_SECRET, body), "X-Razorpay-Event-Id": eventId } };
        },
        /** Lets the next call of `name` happen, but holds back its answer. */
        hold(name) {
            let reached;
            let release;
            const waiting = new Promise((resolve) => { reached = resolve; });
            holds.set(name, { reached, released: new Promise((resolve) => { release = resolve; }) });
            return { reached: waiting, release: () => release() };
        },
        close() {
            server.closeAllConnections();
            return new Promise((resolve) => server.close(resolve));
        },
    };
}

module.exports = { startGateway, hmac };
