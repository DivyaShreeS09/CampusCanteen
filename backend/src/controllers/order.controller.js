const mongoose = require("mongoose");
const Order = require("../models/Order");
const MenuItem = require("../models/MenuItem");
const Slot = require("../models/Slot");
const schedule = require("../services/schedule");
const stock = require("../services/stock");
const payments = require("../services/payments");
const { unchanged, studentKeys } = require("../services/conditional");
const { ACTIVE, HISTORY, transition } = require("../services/orderState");
const { forStudent } = require("../services/views");
const { HttpError, wrap, parse, z, canteen, objectId, idParam } = require("../lib/http");
const { page, after } = require("../lib/cursor");
const { sha256, randomDigits } = require("../lib/security");
const { invalidate } = require("../lib/cache");

const createSchema = z.strictObject({
    canteen,
    slotId: objectId,
    items: z.array(z.strictObject({ menuItemId: objectId, quantity: z.number().int().min(1).max(50) })).min(1, "Your cart is empty").max(30),
    // What the student was shown. Never used for billing — only to detect price changes.
    expectedTotalPaise: z.number().int().min(0).optional(),
});

const idempotencyKey = z.string({ error: "Idempotency-Key header is required" }).regex(/^[A-Za-z0-9_-]{16,80}$/, "Invalid Idempotency-Key header");

function replay(res, existing, hash) {
    if (existing.requestHash !== hash) throw new HttpError(422, "This request key was already used for a different order.", "IDEMPOTENCY_MISMATCH");
    return res.status(200).json(forStudent(existing));
}

// POST /api/orders — the client sends only ids and quantities; all money is computed here.
exports.createOrder = wrap(async (req, res) => {
    const key = parse(idempotencyKey, req.headers["idempotency-key"]);
    const body = parse(createSchema, req.body);

    const quantities = new Map();
    for (const line of body.items) quantities.set(line.menuItemId, (quantities.get(line.menuItemId) || 0) + line.quantity);
    if ([...quantities.values()].some((q) => q > 50)) throw new HttpError(400, "At most 50 of one item per order.", "VALIDATION_ERROR");
    const hash = sha256(JSON.stringify([body.canteen, body.slotId, [...quantities].sort()]));

    // A retry of an order that already succeeded must return it, even if ordering has since closed.
    const previous = await Order.findOne({ student: req.user._id, idempotencyKey: key }).lean();
    if (previous) return replay(res, previous, hash);

    const [settings, slot, menu] = await Promise.all([
        schedule.loadSettings(),
        Slot.findById(body.slotId).lean(),
        MenuItem.find({ _id: { $in: [...quantities.keys()] } }).lean(),
    ]);
    const state = schedule.evaluate(settings, body.canteen);
    if (!state.open) throw new HttpError(403, state.message ? `${state.reason} ${state.message}` : state.reason, "ORDERING_CLOSED");

    const pickup = slot && schedule.availableSlots(settings, [slot], body.canteen)[0];
    if (!pickup) throw new HttpError(409, "That pickup slot is no longer available. Choose another.", "SLOT_UNAVAILABLE");

    const byId = new Map(menu.map((m) => [String(m._id), m]));
    const unavailable = [...quantities.keys()].filter((id) => {
        const item = byId.get(id);
        return !item || item.archived || item.available === false || item.availableAt?.[body.canteen] === false;
    });
    if (unavailable.length) {
        throw new HttpError(409, "Some items are no longer available at this counter. Your cart has been refreshed.", "ITEM_UNAVAILABLE", { menuItemIds: unavailable });
    }

    const lines = [...quantities].map(([id, quantity]) => {
        const item = byId.get(id);
        const unitPricePaise = item.pricePaise ?? Math.round(item.price * 100);
        return { menuItem: item._id, name: item.name, unitPricePaise, quantity, lineTotalPaise: unitPricePaise * quantity, price: unitPricePaise / 100 };
    });
    const totalPaise = lines.reduce((sum, l) => sum + l.lineTotalPaise, 0);
    if (totalPaise < 100) throw new HttpError(400, "The order total must be at least ₹1.", "VALIDATION_ERROR");
    if (body.expectedTotalPaise !== undefined && body.expectedTotalPaise !== totalPaise) {
        throw new HttpError(409, "Prices changed since you added these items. Review the new total.", "PRICE_CHANGED", { totalPaise });
    }

    const tracked = lines.filter((l) => typeof byId.get(String(l.menuItem)).stock?.[body.canteen] === "number");
    for (const line of tracked) line.stockTaken = true;
    const _id = new mongoose.Types.ObjectId();
    const doc = {
        _id,
        code: String(_id).slice(-6).toUpperCase(),
        student: req.user._id,
        studentName: req.user.name,
        items: lines,
        totalPaise,
        totalAmount: totalPaise / 100,
        canteen: body.canteen,
        slot: pickup.time,
        slotId: slot._id,
        pickupDate: pickup.pickupDate,
        pickupAt: pickup.pickupAt,
        idempotencyKey: key,
        requestHash: hash,
        stockReserved: tracked.length > 0,
        history: [{ status: "PENDING", at: new Date(), by: req.user._id, role: "student" }],
    };

    try {
        if (tracked.length) {
            // Stock and order commit together or not at all.
            const session = await mongoose.startSession();
            try {
                await session.withTransaction(async () => {
                    await stock.reserve(tracked, body.canteen, session);
                    await Order.create([doc], { session });
                });
            } finally {
                await session.endSession();
            }
            invalidate("menu:");
        } else {
            await Order.create(doc);
        }
    } catch (err) {
        // Lost the race against an identical submission: return the winner.
        const winner = await Order.findOne({ student: req.user._id, idempotencyKey: key }).lean();
        if (winner) return replay(res, winner, hash);
        throw err;
    }
    res.status(201).json(forStudent(await Order.findById(_id).lean()));
});

const listSchema = z.strictObject({
    scope: z.enum(["active", "history"]).default("active"),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
});

// GET /api/orders/my — newest first by creation time, cursor paginated
exports.getMyOrders = wrap(async (req, res) => {
    const query = parse(listSchema, req.query);
    if (unchanged(req, res, studentKeys(req.user))) return;
    const filter = { student: req.user._id, status: { $in: query.scope === "active" ? ACTIVE : HISTORY }, ...after(query.cursor) };
    const result = await page(Order.find(filter).select("+pickupCode"), query.limit);
    res.json({ orders: result.items.map(forStudent), nextCursor: result.nextCursor });
});

/** Someone else's order is indistinguishable from a missing one. */
async function own(req) {
    const order = await Order.findOne({ _id: idParam(req), student: req.user._id }).select("+pickupCode").lean();
    if (!order) throw new HttpError(404, "Order not found.", "NOT_FOUND");
    return order;
}
exports.own = own;

exports.getOrder = wrap(async (req, res) => {
    if (unchanged(req, res, studentKeys(req.user))) return;
    res.json(forStudent(await own(req)));
});

// Allowed until money has been taken.
exports.cancelOrder = wrap(async (req, res) => {
    const order = await own(req);
    if (order.status === "CANCELLED") return res.json(forStudent(order));
    // Ask the gateway first so an order that was just paid is not cancelled blindly.
    if (order.status === "ACCEPTED" && order.razorpayOrderId) await payments.reconcile(order._id).catch(() => {});
    const updated = await transition({ _id: order._id, student: req.user._id }, "CANCELLED", {
        from: ["PENDING", "ACCEPTED"], actor: req.user, set: { cancelReason: "Cancelled by student" },
    });
    res.json(forStudent(updated));
});

// Student confirmation — only after staff verified the physical handover. Idempotent.
exports.completeOrder = wrap(async (req, res) => {
    const order = await own(req);
    if (order.status === "COMPLETED") return res.json(forStudent(order));
    if (order.status === "READY") throw new HttpError(409, "Show your pickup PIN at the counter first.", "PICKUP_NOT_VERIFIED");
    const updated = await transition({ _id: order._id, student: req.user._id }, "COMPLETED", { from: ["PICKUP_VERIFIED"], actor: req.user });
    res.json(forStudent(updated));
});

exports.newPickupCode = wrap(async (req, res) => {
    const order = await Order.findOneAndUpdate(
        { _id: idParam(req), student: req.user._id, status: { $in: ["PAYMENT_VERIFIED", "PREPARING", "READY"] } },
        { $set: { pickupCode: randomDigits(6), pickupAttempts: 0 } },
        { new: true }
    ).select("+pickupCode").lean();
    if (!order) throw new HttpError(409, "A pickup PIN is not available for this order.", "INVALID_STATE");
    res.json(forStudent(order));
});

// GET /api/orders/:id/receipt — digital receipt for orders where money was captured
exports.getReceipt = wrap(async (req, res) => {
    const order = await own(req);
    if (!["PAID", "REFUND_PENDING", "REFUNDED"].includes(order.paymentStatus)) {
        throw new HttpError(409, "A receipt is available once payment is verified.", "NOT_PAID");
    }
    res.json({
        merchant: "CampusCanteen",
        order: { ...forStudent(order), pickupCode: null },
        customer: req.user.name,
        razorpayOrderId: order.razorpayOrderId || null,
        transactionId: order.razorpayPaymentId || null,
        refundId: order.refund?.id || null,
        currency: "INR",
    });
});
