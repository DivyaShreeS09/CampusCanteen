// Optional food-stock tracking (about physical food, never about pickup slots).
const mongoose = require("mongoose");
const MenuItem = require("../models/MenuItem");
const Order = require("../models/Order");
const { HttpError } = require("../lib/http");
const { invalidate } = require("../lib/cache");

/** Must run inside the caller's transaction so a shortfall rolls everything back. */
async function reserve(lines, canteen, session) {
    const field = `stock.${canteen}`;
    // Consistent lock order avoids two orders deadlocking on each other.
    for (const line of [...lines].sort((a, b) => String(a.menuItem).localeCompare(String(b.menuItem)))) {
        const result = await MenuItem.updateOne(
            { _id: line.menuItem, [field]: { $gte: line.quantity } },
            { $inc: { [field]: -line.quantity } },
            { session }
        );
        if (!result.modifiedCount) throw new HttpError(409, `${line.name} does not have enough stock left.`, "OUT_OF_STOCK");
    }
}

/** Returns reserved stock exactly once, however many callers try. */
async function release(orderId) {
    const session = await mongoose.startSession();
    try {
        let released = false;
        await session.withTransaction(async () => {
            const order = await Order.findOneAndUpdate({ _id: orderId, stockReserved: true }, { $set: { stockReserved: false } }, { session }).lean();
            released = Boolean(order);
            if (!order) return;
            const field = `stock.${order.canteen}`;
            for (const line of order.items) {
                if (line.stockTaken) await MenuItem.updateOne({ _id: line.menuItem, [field]: { $type: "number" } }, { $inc: { [field]: line.quantity } }, { session });
            }
        });
        if (released) invalidate("menu:");
    } finally {
        await session.endSession();
    }
}

module.exports = { reserve, release };
