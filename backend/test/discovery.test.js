// Menu sections, history-based tags and the ordering-hours summary.
const h = require("./helpers");
const test = require("node:test");
const { before, after, beforeEach } = test;
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const config = require("../src/config/env");
const MenuItem = require("../src/models/MenuItem");
const Order = require("../src/models/Order");
const insights = require("../src/services/insights");
const { suggestGroup, groupOf, dietOf } = require("../src/services/categorize");
const { istToUtc } = require("../src/lib/time");
const { invalidate } = require("../src/lib/cache");

before(h.start);
after(h.stop);
beforeEach(async () => {
    await h.reset();
    insights.reset();
});

test("menu sections are suggested from item names, with common spellings", () => {
    const cases = {
        "Chicken Biryani": "biryani", "Veg Biriyani": "biryani", "Egg Briyani": "biryani",
        "Chicken Noodles": "noodles", "Veg Hakka Noodle": "noodles",
        "Plain Dosa": "south-indian", "Idly Sambar": "south-indian", Poori: "south-indian", Parotta: "south-indian",
        "Pani Poori": "snacks", "Dahi Puri": "snacks", Bhelpuri: "snacks", Samosa: "snacks", "Masala Channa": "snacks",
        Tea: "beverages", "Rose Milk": "beverages", "Watermelon Juice": "beverages", "Cold Coffee": "beverages",
        "Vanilla Ice Cream": "desserts", "Gulab Jamun": "desserts",
        "Veg Fried Rice": "meals", "Curd Rice": "meals", "Mini Meals": "meals",
        Coffee: "beverages", "Lemon Juice": "beverages", "Orange Juice": "beverages", "Fresh Juices": "beverages",
        "Mango Milkshake": "beverages", "Cafe Latte": "beverages", "Jal Jeera": "beverages",
        "Chef's Special": "other", "Steamed Corn": "other", // "steamed" is not "tea"
    };
    for (const [name, expected] of Object.entries(cases)) assert.equal(suggestGroup({ name, category: "veg" }), expected, name);
    assert.equal(suggestGroup({ name: "Nannari", category: "drinks" }), "beverages", "the staff category helps when the name does not");
    assert.equal(suggestGroup({ name: "Today's pick", description: "A plate of noodles", category: "veg" }), "noodles");
    assert.equal(groupOf({ name: "Tea", group: "snacks" }), "snacks", "a staff choice wins");
});

test("the menu carries sections and staff can override or clear them", async () => {
    const w = await h.world();
    const read = async () => (await h.client().get("/api/menu?canteen=MAIN")).body[0];
    assert.deepEqual([(await read()).group, (await read()).tag], ["meals", null]);

    assert.equal((await w.staff.put(`/api/menu/${w.food._id}`, { group: "snacks" })).body.group, "snacks");
    assert.equal((await read()).group, "snacks");
    const cleared = await w.staff.put(`/api/menu/${w.food._id}`, { group: null });
    assert.deepEqual([cleared.body.group, cleared.body.suggestedGroup], [null, "meals"]);
    assert.equal((await w.staff.put(`/api/menu/${w.food._id}`, { group: "specials" })).status, 400);
});

test("diet is only what staff recorded, never guessed from a name", () => {
    assert.equal(dietOf({ name: "Tea", category: "drinks" }), null);
    assert.equal(dietOf({ name: "Veg Puff", category: "snacks" }), null);
    assert.equal(dietOf({ name: "Anything", category: "nonveg" }), "nonveg");
    assert.equal(dietOf({ name: "Anything", category: "drinks", diet: "veg" }), "veg");
});

// The edit that failed with `Unrecognized key: "group"` against an outdated server.
test("an older item can be edited as the form sends it, and every field is kept", async () => {
    const w = await h.world();
    await MenuItem.collection.insertOne({ name: "Rose Milk", price: 30, pricePaise: 3000, category: "drinks", available: true, image: "/menu/Rose milk.png", stock: { MAIN: 4, SCAS: null } });
    const old = await MenuItem.findOne({ name: "Rose Milk" }).lean();
    const publicItem = async () => (await h.client().get("/api/menu?canteen=MAIN")).body.find((i) => i._id === String(old._id));
    assert.deepEqual([(await publicItem()).group, (await publicItem()).diet], ["beverages", null], "a record from before sections existed");

    const form = { name: "Rose Milk", price: 35, group: null, image: old.image, description: "Chilled" };
    const saved = await w.staff.put(`/api/menu/${old._id}`, form);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.group, saved.body.suggestedGroup, saved.body.diet, saved.body.category, saved.body.stock.MAIN], [null, "beverages", null, "drinks", 4]);

    const chosen = await w.staff.put(`/api/menu/${old._id}`, { ...form, group: "desserts", diet: "veg" });
    assert.deepEqual([chosen.status, chosen.body.group, chosen.body.diet, chosen.body.category], [200, "desserts", "veg", "drinks"]);
    assert.deepEqual([(await publicItem()).group, (await publicItem()).diet, (await publicItem()).pricePaise], ["desserts", "veg", 3500]);
    assert.equal(await MenuItem.countDocuments({ name: "Rose Milk" }), 1);
});

test("diet and the older category never disagree", async () => {
    const w = await h.world(); // one "veg" item
    const changed = await w.staff.put(`/api/menu/${w.food._id}`, { diet: "nonveg" });
    assert.deepEqual([changed.body.diet, changed.body.category], ["nonveg", "nonveg"]);
    const legacy = await w.staff.put(`/api/menu/${w.food._id}`, { category: "veg" });
    assert.deepEqual([legacy.body.diet, legacy.body.category], ["veg", "veg"]);
    const kind = await w.staff.put(`/api/menu/${w.food._id}`, { category: "snacks" });
    assert.deepEqual([kind.body.diet, kind.body.category], [null, "snacks"]);
});

test("new items need a recorded diet, and unknown fields are still refused", async () => {
    const w = await h.world();
    const base = { name: "Filter Coffee", price: 20 };
    assert.equal((await w.staff.post("/api/menu", base)).status, 400);
    assert.equal((await w.staff.post("/api/menu", { ...base, diet: "vegan" })).status, 400);
    assert.equal((await w.staff.post("/api/menu", { ...base, diet: "veg", isAdmin: true })).status, 400);
    const made = await w.staff.post("/api/menu", { ...base, diet: "veg" });
    assert.deepEqual([made.status, made.body.diet, made.body.category, made.body.group, made.body.suggestedGroup], [201, "veg", "veg", null, "beverages"]);
});

test("staff see what Automatic would choose; others cannot ask", async () => {
    const w = await h.world();
    assert.deepEqual((await w.staff.get("/api/menu/suggest?name=Cold%20Coffee")).body, { group: "beverages" });
    assert.deepEqual((await w.staff.get("/api/menu/suggest?name=Nannari&category=drinks")).body, { group: "beverages" });
    assert.deepEqual((await w.staff.get("/api/menu/suggest?name=")).body, { group: "other" });
    assert.equal((await w.staff.get("/api/menu/suggest?name=x&extra=1")).status, 400);
    assert.equal((await w.student.get("/api/menu/suggest?name=Tea")).status, 403);
    assert.equal((await h.client().get("/api/menu/suggest?name=Tea")).status, 401);
});

const NOW = () => istToUtc("2030-01-07", 665);
const daysAgo = (days) => new Date(NOW().getTime() - days * 86400000);

/** A finished order written directly, as history would look. */
function past(item, { quantity = 1, age = 1, canteen = "MAIN", status = "COMPLETED", prepMinutes, extra, paymentId } = {}) {
    const at = daysAgo(age);
    const line = (i, q) => ({ menuItem: i._id, name: i.name, price: i.price, quantity: q });
    return {
        student: new mongoose.Types.ObjectId(),
        items: [line(item, quantity), ...(extra ? [line(extra, 1)] : [])],
        totalAmount: item.price * quantity,
        canteen,
        status,
        createdAt: at,
        completedAt: at,
        ...(paymentId ? { razorpayPaymentId: paymentId } : {}),
        ...(prepMinutes ? { preparingAt: new Date(at.getTime() - prepMinutes * 60000), readyAt: at } : {}),
    };
}
const record = (orders) => Order.collection.insertMany(orders);
const times = (count, make) => Array.from({ length: count }, (_, i) => make(i));

const tags = async (canteen = "MAIN") => {
    insights.reset();
    invalidate("menu:");
    const body = (await h.client().get(`/api/menu?canteen=${canteen}`)).body;
    return Object.fromEntries(body.map((i) => [i.name, i.tag]));
};

/** Menu items that were all set up long ago, so none counts as new. */
async function established(...names) {
    const items = await Promise.all(names.map((name) => h.item({ name })));
    await MenuItem.collection.updateMany({}, { $set: { createdAt: daysAgo(200) } });
    return items;
}

test("Bestseller needs enough completed sales at this counter in the last week", async () => {
    const [a, b, c, d, e] = await established("A", "B", "C", "D", "E");
    await record([
        ...times(9, () => past(a)), // one short of the minimum
        ...times(2, () => past(b, { quantity: 20 })), // many units but too few orders
        ...times(12, () => past(c)),
        ...times(12, () => past(d, { age: 9 })), // last week's news
        ...times(12, () => past(e, { status: "CANCELLED" })),
        ...times(12, () => past(e, { status: "REFUNDED" })),
        ...times(12, () => past(e, { status: "EXPIRED" })),
        ...times(12, () => past(a, { canteen: "SCAS" })),
    ]);
    assert.deepEqual(await tags(), { A: null, B: null, C: "BESTSELLER", D: null, E: null });
    assert.equal((await tags("SCAS")).A, "BESTSELLER", "each counter has its own history");
});

test("only the three strongest sellers are called bestsellers", async () => {
    const items = await established("A", "B", "C", "D");
    await record(items.flatMap((item, i) => times(14 - i, () => past(item))));
    assert.deepEqual(await tags(), { A: "BESTSELLER", B: "BESTSELLER", C: "BESTSELLER", D: null });
});

test("Trending needs a real rise from a meaningful starting point", () => {
    const row = (id, units, previous, orders = 1) => ({ _id: id, units, previous, orders });
    const result = insights.qualify({
        sales: [row("rising", 15, 10), row("from-nothing", 12, 1), row("flat", 14, 10), row("small", 9, 5)],
        preparation: [],
    });
    assert.deepEqual([...result.trending], ["rising"]);
    assert.equal(result.bestseller.size, 0);
});

test("Quick Pick uses preparation times of single-dish orders only", async () => {
    const [quick, slow, shared, few, side] = await established("Quick", "Slow", "Shared", "Few", "Side");
    await record([
        ...times(5, () => past(quick, { prepMinutes: 6 })),
        ...times(5, () => past(slow, { prepMinutes: 18 })),
        ...times(6, () => past(shared, { prepMinutes: 4, extra: side })), // cannot be attributed
        ...times(4, () => past(few, { prepMinutes: 3 })),
    ]);
    assert.deepEqual(await tags(), { Few: null, Quick: "QUICK_PICK", Shared: null, Side: null, Slow: null });
});

test("New means added recently, after the menu was set up", async () => {
    await established("Old");
    const added = await h.item({ name: "Added" });
    await MenuItem.collection.updateOne({ _id: added._id }, { $set: { createdAt: daysAgo(3) } });
    assert.deepEqual(await tags(), { Added: "NEW", Old: null });

    // A menu that was all created together has nothing "new" about it.
    await MenuItem.collection.updateMany({}, { $set: { createdAt: daysAgo(2) } });
    assert.deepEqual(await tags(), { Added: null, Old: null });
});

test("pretend payments are not counted once a real gateway is in use", async () => {
    const [a] = await established("A");
    await record(times(12, (i) => past(a, { paymentId: `pay_mock${i}` })));
    assert.equal((await tags()).A, "BESTSELLER", "a demonstration shows its own test orders");
    const provider = config.payments.provider;
    config.payments.provider = "razorpay";
    try {
        assert.equal((await tags()).A, null);
    } finally {
        config.payments.provider = provider;
    }
});

test("ordering status explains why it is closed and when it next opens", async () => {
    const w = await h.world();
    const main = async () => (await h.client().get("/api/settings/ordering-status")).body.canteens.MAIN;
    const put = async (path, body) => assert.equal((await w.staff.put(`/api/staff/settings/${path}`, body)).status, 200);

    let state = await main(); // Monday 11:05, inside the 11:00–12:15 window
    assert.deepEqual([state.open, state.code, state.current.end, state.nextOpening], [true, null, "12:15", null]);
    assert.deepEqual(state.today.map((win) => win.start), ["08:15", "11:00", "13:15"]);

    h.setTime("2030-01-07", 750); // 12:30
    state = await main();
    assert.deepEqual([state.code, state.current, state.nextOpening], ["OUTSIDE_HOURS", null, { date: "2030-01-07", time: "13:15", today: true }]);

    await put("schedule", { closures: [{ from: istToUtc("2030-01-07", 780), to: istToUtc("2030-01-07", 820), canteen: "MAIN", reason: "Cleaning" }] });
    assert.equal((await main()).nextOpening.time, "13:40", "a closure delays the opening");

    await put("schedule", { closures: [], holidays: [{ date: "2030-01-07", canteen: "ALL", reason: "Pongal" }] });
    state = await main();
    assert.deepEqual([state.code, state.today, state.nextOpening], ["HOLIDAY", [], { date: "2030-01-08", time: "08:15", today: false }]);

    await put("ordering", { canteens: { MAIN: { mode: "CLOSED" } } });
    state = await main();
    assert.deepEqual([state.code, state.nextOpening], ["PAUSED", null], "no promise while staff have paused ordering");
});
