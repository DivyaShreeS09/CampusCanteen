const mongoose = require("mongoose");

const STATUSES = [
    "PENDING",          // placed, waiting for staff
    "ACCEPTED",         // approved, awaiting payment
    "PAYMENT_VERIFIED", // captured payment confirmed with the gateway
    "PREPARING",
    "READY",
    "PICKUP_VERIFIED",  // staff checked the student's pickup PIN at handover
    "COMPLETED",
    "REJECTED",
    "CANCELLED",
    "EXPIRED",
    "REFUND_PENDING",
    "REFUNDED",
];

const orderItemSchema = new mongoose.Schema({
    menuItem: { type: mongoose.Schema.Types.ObjectId, ref: "MenuItem" },
    name: { type: String, required: true },
    unitPricePaise: { type: Number, min: 0 },
    lineTotalPaise: { type: Number, min: 0 },
    price: { type: Number, required: true, min: 0 }, // rupees snapshot (legacy readers)
    quantity: { type: Number, required: true, min: 1 },
    stockTaken: Boolean, // deducted from tracked stock, so a cancellation returns it
}, { _id: false });

const orderSchema = new mongoose.Schema({
    student: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    studentName: { type: String },
    code: { type: String }, // short human reference shown at the counter
    items: {
        type: [orderItemSchema],
        validate: { validator: (arr) => arr.length > 0, message: "Order must contain at least one item" },
    },
    totalPaise: { type: Number, min: 0 },
    totalAmount: { type: Number, required: true, min: 0 },
    canteen: { type: String, enum: ["MAIN", "SCAS"], default: "MAIN" },

    slot: { type: String }, // label snapshot
    slotId: { type: mongoose.Schema.Types.ObjectId, ref: "Slot" },
    pickupDate: { type: String }, // IST YYYY-MM-DD
    pickupAt: { type: Date },

    status: { type: String, enum: STATUSES, default: "PENDING" },
    paymentStatus: { type: String, enum: ["PENDING", "PAID", "FAILED", "REFUND_PENDING", "REFUNDED"], default: "PENDING" },

    paymentToken: { type: String }, // legacy payment links
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },
    paymentMethod: { type: String },
    paymentExpiresAt: { type: Date },
    gatewayLockAt: { type: Date },
    // A payment id the browser reported with a valid signature, while the gateway could not yet confirm it.
    paymentClaim: { paymentId: String, at: Date },
    attempts: [{ _id: false, paymentId: String, status: String, amountPaise: Number, method: String, error: String, source: String, at: Date }],
    extraCaptures: [String],
    reviewFlag: { type: String },
    refund: {
        status: { type: String, enum: ["none", "processing", "processed", "failed"], default: "none" },
        id: String,
        amountPaise: Number,
        requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        requestedAt: Date,
        processedAt: Date,
        error: String,
    },

    pickupCode: { type: String, select: false },
    pickupAttempts: { type: Number, default: 0 },

    stockReserved: { type: Boolean, default: false },
    idempotencyKey: { type: String },
    requestHash: { type: String },

    history: [{ _id: false, status: String, at: Date, by: { type: mongoose.Schema.Types.ObjectId }, role: String, note: String }],
    acceptedAt: Date,
    paidAt: Date,
    preparingAt: Date,
    readyAt: Date,
    pickupVerifiedAt: Date,
    completedAt: Date,
    rejectedAt: Date,
    cancelledAt: Date,
    expiredAt: Date,
    refundedAt: Date,
    cancelReason: String,
}, { timestamps: true });

orderSchema.index({ student: 1, createdAt: -1, _id: -1 });
orderSchema.index({ student: 1, status: 1, createdAt: -1, _id: -1 });
orderSchema.index({ canteen: 1, status: 1, createdAt: -1, _id: -1 });
orderSchema.index({ canteen: 1, createdAt: -1, _id: -1 });
orderSchema.index({ createdAt: -1, _id: -1 });
orderSchema.index({ canteen: 1, updatedAt: 1, _id: 1 });
orderSchema.index({ pickupDate: 1, canteen: 1, status: 1 });
orderSchema.index({ status: 1, paymentExpiresAt: 1 });
orderSchema.index({ status: 1, pickupAt: 1 });
orderSchema.index({ code: 1 });
// "Greater than the empty string" selects exactly the real values, and unlike
// { $type: "string" } the query planner will use such an index for a lookup.
const present = { $gt: "" };
orderSchema.index({ paymentToken: 1 }, { partialFilterExpression: { paymentToken: present } });
orderSchema.index({ razorpayOrderId: 1 }, { unique: true, name: "razorpayOrderId_unique", partialFilterExpression: { razorpayOrderId: present } });
orderSchema.index({ razorpayPaymentId: 1 }, { unique: true, name: "razorpayPaymentId_unique", partialFilterExpression: { razorpayPaymentId: present } });
orderSchema.index({ student: 1, idempotencyKey: 1 }, { unique: true, name: "idempotency_unique", partialFilterExpression: { idempotencyKey: present } });
orderSchema.index({ stockReserved: 1, status: 1 }, { partialFilterExpression: { stockReserved: true } });
// The few orders waiting for a person to look at them.
orderSchema.index({ createdAt: -1 }, { name: "review_queue", partialFilterExpression: { reviewFlag: present } });

orderSchema.statics.STATUSES = STATUSES;

module.exports = mongoose.model("Order", orderSchema);
