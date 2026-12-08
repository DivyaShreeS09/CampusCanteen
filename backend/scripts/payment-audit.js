// Compares what Razorpay says was captured with what the database recorded.
// Read-only on both sides, and it only accepts test-mode keys.
//
//   MONGO_URI=… RAZORPAY_KEY_ID=rzp_test_… RAZORPAY_KEY_SECRET=… \
//     node scripts/payment-audit.js [--hours 24] [--report <file.json>]
//
// Exit code 0: every captured payment is recorded exactly once. 1: something is not.
// Payer details returned by the gateway (email, phone) are never printed or saved.
const fs = require("fs");
const path = require("path");
const { connect, main } = require("./lib");

const MOVED = new Set(["captured", "refunded"]); // money left the payer
const RECORDED_AS_PAID = ["PAID", "REFUND_PENDING", "REFUNDED"];

/**
 * `payments` are the gateway's records since `since`; `orders` is the collection.
 * Each problem names an order code and gateway ids, nothing about the person.
 */
async function audit({ payments, orders, since }) {
    const result = { gatewayPayments: payments.length, captured: 0, recorded: 0, extraCapturesFlagged: 0, problems: [] };
    const problem = (kind, payment, order, detail = {}) => result.problems.push({
        kind,
        paymentId: payment?.id,
        gatewayOrderId: payment?.order_id ?? order?.razorpayOrderId,
        order: order?.code,
        orderStatus: order?.status,
        ...detail,
    });
    const fields = { code: 1, status: 1, paymentStatus: 1, totalPaise: 1, totalAmount: 1, razorpayOrderId: 1, razorpayPaymentId: 1, extraCaptures: 1, paymentExpiresAt: 1 };
    const atGateway = new Set();

    for (const payment of payments) {
        if (!MOVED.has(payment.status)) continue;
        result.captured++;
        atGateway.add(payment.id);
        const order = payment.order_id ? await orders.findOne({ razorpayOrderId: payment.order_id }, { projection: fields }) : null;
        if (!order) {
            problem("captured with no matching order", payment, null, { amountPaise: payment.amount });
            continue;
        }
        const expected = order.totalPaise ?? Math.round(order.totalAmount * 100);
        if (order.razorpayPaymentId === payment.id) {
            if (!RECORDED_AS_PAID.includes(order.paymentStatus)) problem("payment id stored but order not marked paid", payment, order, { paymentStatus: order.paymentStatus });
            else if (payment.amount !== expected) problem("amount differs from the order", payment, order, { amountPaise: payment.amount, expectedPaise: expected });
            else result.recorded++;
        } else if (order.extraCaptures?.includes(payment.id)) {
            result.extraCapturesFlagged++; // a second payment for one order: flagged for a person
        } else {
            problem("CAPTURED BUT NOT RECORDED", payment, order, { amountPaise: payment.amount, paymentWindowEnds: order.paymentExpiresAt });
        }
    }

    // And the other way round: nothing marked paid without the gateway agreeing.
    const paid = orders.find({ paymentStatus: { $in: RECORDED_AS_PAID }, paidAt: { $gte: since } }, { projection: fields });
    for await (const order of paid) {
        if (!atGateway.has(order.razorpayPaymentId)) problem("marked paid but the gateway reports no captured payment", { id: order.razorpayPaymentId }, order);
    }
    return result;
}

/** All payments since `from`, following the gateway's pages. */
async function fetchPayments(gateway, from) {
    const all = [];
    for (let skip = 0; ; skip += 100) {
        const { items = [] } = await gateway.payments.all({ from: Math.floor(from.getTime() / 1000), count: 100, skip });
        all.push(...items);
        if (items.length < 100) return all;
    }
}

module.exports = { audit, fetchPayments };

if (require.main === module) {
    main(async () => {
        const argument = (name) => {
            const at = process.argv.indexOf(name);
            return at === -1 ? null : process.argv[at + 1];
        };
        const hours = Number(argument("--hours") || 24);
        if (!(hours > 0)) throw new Error("--hours must be a positive number");
        const { RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: keySecret } = process.env;
        if (!keyId?.startsWith("rzp_test_") || !keySecret) throw new Error("Set RAZORPAY_KEY_ID (test mode, rzp_test_…) and RAZORPAY_KEY_SECRET. Live keys are refused.");

        const Razorpay = require("razorpay");
        const since = new Date(Date.now() - hours * 3600000);
        const db = await connect();
        // An hour of margin: a payment is created a little before it is recorded.
        const payments = await fetchPayments(new Razorpay({ key_id: keyId, key_secret: keySecret }), new Date(since.getTime() - 3600000));
        const result = { checkedAt: new Date().toISOString(), hours, database: db.databaseName, ...(await audit({ payments, orders: db.collection("orders"), since })) };

        console.log(JSON.stringify(result, null, 2));
        const file = argument("--report");
        if (file) {
            fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
            fs.writeFileSync(file, JSON.stringify(result, null, 2));
        }
        if (result.problems.length) throw new Error(`${result.problems.length} problem(s) found`);
        console.log(`All ${result.captured} captured payment(s) are accounted for.`);
    });
}
