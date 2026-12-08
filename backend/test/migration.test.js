const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const mongoose = require("mongoose");
const h = require("./helpers");
const migrate = require("../scripts/migrate");
const { backup, restore, isLocal } = require("../scripts/lib");
const { indexProblems } = require("../src/config/indexes");

before(h.start);
after(h.stop);

const id = () => new mongoose.Types.ObjectId();
const quiet = { log: () => {} };

async function seedLegacy(db) {
    await db.dropDatabase();
    await db.collection("users").createIndex({ email: 1 }, { unique: true });
    const student = id();
    await db.collection("users").insertMany([
        { _id: student, name: "Meena", email: "meena@example.edu", password: "$2a$10$x", role: "student" },
        { _id: id(), name: "Canteen Staff", email: "staff@legacy.example", password: "$2a$10$y", role: "staff" },
    ]);
    await db.collection("menuitems").insertOne({ name: "Tea", price: 12, category: "drinks", available: true });
    const order = (status, extra = {}) => ({
        _id: id(), student, status, canteen: "MAIN", totalAmount: 24, paymentStatus: "PENDING",
        items: [{ name: "Tea", price: 12, quantity: 2 }], createdAt: new Date(), ...extra,
    });
    const orders = {
        submittedUnpaid: order("PAYMENT_SUBMITTED"),
        preparing: order("PREPARING", { paymentStatus: "PAID", razorpayPaymentId: "pay_a" }),
        cancelledPaid: order("CANCELLED", { paymentStatus: "PAID", razorpayPaymentId: "pay_b" }),
        duplicateId: order("COMPLETED", { paymentStatus: "PAID", razorpayPaymentId: "pay_a", createdAt: new Date(Date.now() + 1000) }),
        underpriced: order("COMPLETED", { totalAmount: 0.01 }),
        accepted: order("ACCEPTED"),
    };
    await db.collection("orders").insertMany(Object.values(orders));
    await db.collection("paymentsessions").insertOne({ orderId: orders.accepted._id, token: "tok_legacy_0123456789", expiresAt: new Date() });
    await db.collection("slots").insertMany([
        { time: "11:00 AM", active: true, order: 3 },
        { time: "11:00 AM", active: true, order: 9 },
        { time: "whenever", active: true, order: 10 },
        { time: "12:00 PM", active: false, order: 7 },
    ]);
    await db.collection("settings").insertOne({ _id: "GLOBAL", overrideMode: "CLOSED", message: "Exam week" });
    return orders;
}

const snapshot = async (db) => {
    const out = {};
    for (const name of ["users", "menuitems", "orders", "slots", "settings", "paymentsessions"]) {
        out[name] = JSON.stringify(await db.collection(name).find().sort({ _id: 1 }).toArray());
    }
    return out;
};

test("dry run writes nothing; apply converts safely; a second run is a no-op", async () => {
    const db = mongoose.connection.db;
    const orders = await seedLegacy(db);
    const before = await snapshot(db);

    const planned = await migrate(db, quiet);
    assert.deepEqual(await snapshot(db), before, "dry run must not write");
    assert.equal(planned["orders upgraded"], 6);

    await migrate(db, { apply: true, ...quiet });
    const get = (key) => db.collection("orders").findOne({ _id: orders[key]._id });
    assert.equal((await get("submittedUnpaid")).status, "ACCEPTED");
    assert.match((await get("preparing")).pickupCode, /^\d{6}$/);
    assert.equal((await get("cancelledPaid")).status, "REFUND_PENDING");
    assert.equal((await get("duplicateId")).legacy_razorpayPaymentId, "pay_a");
    assert.equal((await get("underpriced")).reviewFlag, "LEGACY_TOTAL_MISMATCH");
    const accepted = await get("accepted");
    assert.equal(accepted.paymentToken, "tok_legacy_0123456789");
    assert.equal(accepted.totalPaise, 2400);
    assert.equal(accepted.studentName, "Meena");

    assert.equal(await db.collection("users").countDocuments(), 2, "no user is deleted");
    assert.equal((await db.collection("users").findOne({ role: "staff" })).active, false);
    assert.equal((await db.collection("menuitems").findOne()).pricePaise, 1200);
    const slots = await db.collection("slots").find().sort({ order: 1 }).toArray();
    assert.equal(slots.length, 4);
    assert.deepEqual(slots.map((s) => [s.minutes ?? null, s.active]), [[660, true], [720, false], [null, false], [null, false]]);
    const settings = await db.collection("settings").findOne();
    assert.equal(settings.overrideMode, "CLOSED", "existing switch is preserved");
    assert.equal(settings.message, "Exam week");
    assert.equal(settings.windows.length, 3);
    const indexes = (await db.collection("users").indexes()).map((i) => i.name);
    assert.ok(!indexes.includes("email_1") && indexes.includes("email_unique"));
    assert.ok((await db.collection("orders").indexes()).some((i) => i.name === "idempotency_unique"));

    const after = await snapshot(db);
    const again = await migrate(db, { apply: true, ...quiet });
    assert.deepEqual(Object.keys(again), ["indexes ensured"]);
    assert.deepEqual(await snapshot(db), after);
});

test("the migration leaves every index the server requires, replacing outdated ones", async () => {
    const db = mongoose.connection.db;
    await seedLegacy(db);
    // As an earlier build declared it: the same key, but unusable for sign-in lookups.
    await db.collection("users").createIndex({ staffId: 1 }, { unique: true, name: "staffId_unique", partialFilterExpression: { staffId: { $type: "string" } } });
    assert.ok((await indexProblems()).length > 10, "an unmigrated database is recognised");
    await migrate(db, { apply: true, ...quiet });
    assert.deepEqual((await indexProblems()).map((p) => `${p.collection} ${JSON.stringify(p.key)}`), []);
});

test("backup and restore round-trip data, types and indexes", async () => {
    const db = mongoose.connection.db;
    await seedLegacy(db);
    await migrate(db, { apply: true, ...quiet });
    const original = await snapshot(db);
    const indexCount = (await db.collection("orders").indexes()).length;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "canteen-backup-"));
    try {
        await backup(db, directory);
        await assert.rejects(restore(db, directory), /not empty/);
        await db.dropDatabase();
        await restore(db, directory);
        assert.deepEqual(await snapshot(db), original);
        assert.equal((await db.collection("orders").indexes()).length, indexCount);
        assert.ok((await db.collection("orders").findOne())._id instanceof mongoose.mongo.ObjectId);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("development seeding refuses anything that does not look local", () => {
    assert.ok(isLocal("mongodb://127.0.0.1:27017/x"));
    assert.ok(isLocal("mongodb://localhost/x"));
    assert.ok(!isLocal("mongodb+srv://u:p@cluster.mongodb.net/x"));
    assert.ok(!isLocal("mongodb://localhost.evil.example/x"));
});
