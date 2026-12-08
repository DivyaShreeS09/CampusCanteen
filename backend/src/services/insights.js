// Menu tags earned from this counter's own order history. Nothing is assigned by
// hand and nothing is shown without enough evidence. One aggregation per counter
// every few minutes, however many people are reading the menu.
const Order = require("../models/Order");
const config = require("../config/env");
const logger = require("../lib/logger");
const { clock } = require("../lib/time");

const DAY = 24 * 60 * 60 * 1000;

const RULES = Object.freeze({
    salesDays: 7, // completed sales in the last week, compared with the week before
    bestseller: { minUnits: 10, minOrders: 5, top: 3 },
    trending: { minUnits: 10, minPreviousUnits: 5, ratio: 1.5 },
    // Preparation time is read only from orders of a single dish, so that no
    // dish is credited with time spent on another.
    quickPick: { days: 30, minSamples: 5, maxMedianMinutes: 10, minMinutes: 1, maxMinutes: 120 },
    // New: added in the last two weeks, and after the menu was first set up.
    newItem: { days: 14, afterMenuStartMs: DAY },
});

const REFRESH_MS = 5 * 60 * 1000;

async function history(canteen, now) {
    const since = (days) => new Date(now.getTime() - days * DAY);
    const week = since(RULES.salesDays);
    const fortnight = since(RULES.salesDays * 2);
    const match = {
        canteen,
        status: "COMPLETED", // cancelled, expired, failed and refunded orders are other states
        // Pickup is same-day, so this uses the existing (canteen, status, createdAt) index.
        createdAt: { $gte: since(RULES.quickPick.days + 1) },
    };
    // Payments made with the pretend gateway are not sales once a real one is in use.
    if (config.payments.provider !== "mock") match.razorpayPaymentId = { $not: /^pay_mock/ };

    const [result] = await Order.aggregate([
        { $match: match },
        {
            $facet: {
                sales: [
                    { $match: { completedAt: { $gte: fortnight } } },
                    { $unwind: "$items" },
                    {
                        $group: {
                            _id: "$items.menuItem",
                            units: { $sum: { $cond: [{ $gte: ["$completedAt", week] }, "$items.quantity", 0] } },
                            orders: { $addToSet: { $cond: [{ $gte: ["$completedAt", week] }, "$_id", "$$REMOVE"] } },
                            previous: { $sum: { $cond: [{ $lt: ["$completedAt", week] }, "$items.quantity", 0] } },
                        },
                    },
                    { $project: { units: 1, previous: 1, orders: { $size: "$orders" } } },
                ],
                preparation: [
                    { $match: { items: { $size: 1 }, preparingAt: { $ne: null }, readyAt: { $ne: null }, completedAt: { $gte: since(RULES.quickPick.days) } } },
                    { $project: { item: { $arrayElemAt: ["$items.menuItem", 0] }, minutes: { $divide: [{ $subtract: ["$readyAt", "$preparingAt"] }, 60000] } } },
                    { $match: { minutes: { $gte: RULES.quickPick.minMinutes, $lte: RULES.quickPick.maxMinutes } } },
                    { $group: { _id: "$item", minutes: { $push: "$minutes" } } },
                ],
            },
        },
    ]).option({ maxTimeMS: 5000 });
    return result || { sales: [], preparation: [] };
}

const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** Item ids that qualify for each history-based tag. */
function qualify({ sales, preparation }) {
    const { bestseller, trending, quickPick } = RULES;
    const ids = (rows) => new Set(rows.map((row) => String(row._id)));
    return {
        bestseller: ids(sales
            .filter((s) => s.units >= bestseller.minUnits && s.orders >= bestseller.minOrders)
            .sort((a, b) => b.units - a.units || String(a._id).localeCompare(String(b._id)))
            .slice(0, bestseller.top)),
        trending: ids(sales.filter((s) => s.units >= trending.minUnits && s.previous >= trending.minPreviousUnits && s.units >= s.previous * trending.ratio)),
        quickPick: ids(preparation.filter((p) => p.minutes.length >= quickPick.minSamples && median(p.minutes) <= quickPick.maxMedianMinutes)),
    };
}

const EMPTY = qualify({ sales: [], preparation: [] });
const known = new Map(); // canteen -> { at, value, loading }

/** The last result at once, refreshed in the background when it has aged. */
async function evidenceFor(canteen) {
    const entry = known.get(canteen) || { at: 0, value: null, loading: null };
    known.set(canteen, entry);
    if (Date.now() - entry.at >= REFRESH_MS) {
        entry.loading ||= history(canteen, clock.now())
            .then((result) => { entry.value = qualify(result); })
            // Tags are a nicety: the menu is served without them if this fails.
            .catch((err) => logger.warn("menu tags unavailable", { canteen, error: err.message }))
            .finally(() => { entry.at = Date.now(); entry.loading = null; });
        if (!entry.value) await entry.loading;
    }
    return entry.value || EMPTY;
}

/** Returns item -> tag (or null). `items` are the menu documents being shown. */
async function tagger(canteen, items) {
    const evidence = await evidenceFor(canteen);
    const created = items.map((i) => new Date(i.createdAt || 0).getTime()).filter(Boolean);
    const menuStart = created.length ? Math.min(...created) : 0;
    const now = clock.now().getTime();
    const isNew = (item) => {
        const at = new Date(item.createdAt || 0).getTime();
        return at > menuStart + RULES.newItem.afterMenuStartMs && now - at <= RULES.newItem.days * DAY;
    };
    return (item) => {
        const id = String(item._id);
        if (evidence.bestseller.has(id)) return "BESTSELLER";
        if (evidence.trending.has(id)) return "TRENDING";
        if (evidence.quickPick.has(id)) return "QUICK_PICK";
        return isNew(item) ? "NEW" : null;
    };
}

const reset = () => known.clear();

module.exports = { RULES, tagger, qualify, reset };
