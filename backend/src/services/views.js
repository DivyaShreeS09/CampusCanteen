// Explicit response shapes so internal fields never leak by accident.
const { ACTIVE } = require("./orderState");
const { totalPaiseOf } = require("./payments");

const TIMES = ["createdAt", "updatedAt", "acceptedAt", "paidAt", "preparingAt", "readyAt", "pickupVerifiedAt", "completedAt", "rejectedAt", "cancelledAt", "expiredAt", "refundedAt", "paymentExpiresAt", "pickupAt"];
const PIN_VISIBLE = ["PAYMENT_VERIFIED", "PREPARING", "READY"];

function base(order) {
    const view = {
        _id: String(order._id),
        code: order.code || String(order._id).slice(-6).toUpperCase(),
        canteen: order.canteen,
        status: order.status,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod || null,
        slot: order.slot || null,
        pickupDate: order.pickupDate || null,
        cancelReason: order.cancelReason || null,
        totalPaise: totalPaiseOf(order),
        items: (order.items || []).map((i) => ({
            menuItem: i.menuItem ? String(i.menuItem) : null,
            name: i.name,
            quantity: i.quantity,
            unitPricePaise: i.unitPricePaise ?? Math.round(i.price * 100),
        })),
        active: ACTIVE.includes(order.status),
        refundStatus: order.refund?.status && order.refund.status !== "none" ? order.refund.status : null,
    };
    for (const key of TIMES) view[key] = order[key] || null;
    return view;
}

/** Only the owner ever receives the pickup PIN. */
/** The browser reported a signed payment that the gateway has not yet confirmed. */
const verifying = (order) => Boolean(order.paymentClaim?.paymentId) && order.status === "ACCEPTED" && ["PENDING", "FAILED"].includes(order.paymentStatus);

const forStudent = (order) => ({
    ...base(order),
    paymentVerifying: verifying(order),
    transactionId: order.razorpayPaymentId || null,
    pickupCode: PIN_VISIBLE.includes(order.status) ? order.pickupCode || null : null,
});

const forStaff = (order) => ({
    ...base(order),
    studentName: order.studentName || order.student?.name || "Student",
    paymentVerifying: verifying(order),
    transactionId: order.razorpayPaymentId || null,
    reviewFlag: order.reviewFlag || null,
    pickupLocked: (order.pickupAttempts || 0) >= 5,
});

const forStaffDetail = (order) => ({
    ...forStaff(order),
    razorpayOrderId: order.razorpayOrderId || null,
    attempts: order.attempts || [],
    history: (order.history || []).map(({ status, at, role, note }) => ({ status, at, role, note })),
});

module.exports = { forStudent, forStaff, forStaffDetail };
