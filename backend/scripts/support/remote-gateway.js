// Preloaded into a test server process (`node --require`): its mock gateway then
// talks to the shared one in gateway.js. Application code is not changed.
if (process.env.NODE_ENV === "production" || process.env.PAYMENT_PROVIDER !== "mock") {
    throw new Error("remote-gateway is for tests with PAYMENT_PROVIDER=mock only.");
}
const url = process.env.TEST_GATEWAY_URL;
if (url) {
    const client = require("../../src/services/razorpay.service").getClient();
    const rpc = async (name, ...args) => {
        const res = await fetch(`${url}/${name}`, { method: "POST", body: JSON.stringify(args) });
        if (!res.ok) throw new Error("gateway unavailable");
        const result = await res.json();
        if (result === null) throw new Error("payment not found");
        return result;
    };
    client.orders.create = (data) => rpc("orders.create", data);
    client.orders.fetchPayments = (orderId) => rpc("orders.fetchPayments", orderId);
    client.payments.fetch = (paymentId) => rpc("payments.fetch", paymentId);
    client.payments.refund = (paymentId, data) => rpc("payments.refund", paymentId, data);
    client.payments.fetchMultipleRefund = (paymentId) => rpc("payments.fetchMultipleRefund", paymentId);
}
