// Upgrades data created by the previous application version. Nothing is deleted
// except obsolete or outdated indexes; every step is safe to run again.
//   npm run migrate              dry run (default): report only
//   npm run migrate -- --apply   back up, then apply
const crypto = require("crypto");
const { connect, backup, timestampDir, main } = require("./lib");
const { LEGACY_WINDOWS, DEFAULT_SCHEDULE_INFO } = require("../src/config/defaults");
const { labelToMinutes } = require("../src/lib/time");
const { models, indexProblems } = require("../src/config/indexes");

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const paise = (rupees) => Math.round(Number(rupees || 0) * 100);

async function migrate(db, { apply = false, log = console.log, windowMinutes = 15 } = {}) {
    const report = {};
    const collection = (name) => db.collection(name);
    const note = (key, n = 1) => { report[key] = (report[key] || 0) + n; };
    const update = async (name, filter, change, key) => {
        note(key);
        if (apply) await collection(name).updateOne(filter, change);
    };

    for await (const item of collection("menuitems").find({ $or: [{ pricePaise: { $exists: false } }, { archived: { $exists: false } }] })) {
        const set = {};
        if (item.pricePaise === undefined) set.pricePaise = paise(item.price);
        if (item.archived === undefined) set.archived = false;
        await update("menuitems", { _id: item._id }, { $set: set }, "menu items converted to paise");
    }

    // Gateway ids must be unique before the index can exist.
    for (const field of ["razorpayOrderId", "razorpayPaymentId"]) {
        const duplicates = await collection("orders").aggregate([
            { $match: { [field]: { $type: "string" } } },
            { $sort: { createdAt: 1 } },
            { $group: { _id: `$${field}`, ids: { $push: "$_id" } } },
            { $match: { "ids.1": { $exists: true } } },
        ]).toArray();
        for (const { _id: value, ids } of duplicates) {
            for (const id of ids.slice(1)) {
                await update("orders", { _id: id }, { $set: { [`legacy_${field}`]: value, reviewFlag: "DUPLICATE_GATEWAY_ID" }, $unset: { [field]: 1 } }, `duplicate ${field} set aside for review`);
            }
        }
    }

    const names = new Map((await collection("users").find({}, { projection: { name: 1 } }).toArray()).map((u) => [String(u._id), u.name]));
    const sessions = new Map((await collection("paymentsessions").find({}).toArray()).map((s) => [String(s.orderId), s]));

    for await (const order of collection("orders").find({ totalPaise: { $exists: false } })) {
        const items = (order.items || []).map((i) => ({
            ...i,
            unitPricePaise: paise(i.price),
            lineTotalPaise: paise(i.price) * i.quantity,
        }));
        const set = {
            items,
            totalPaise: paise(order.totalAmount),
            code: String(order._id).slice(-6).toUpperCase(),
            studentName: names.get(String(order.student)) || "Student",
            paymentStatus: order.paymentStatus || "PENDING",
        };
        if (set.totalPaise !== items.reduce((s, i) => s + i.lineTotalPaise, 0)) {
            set.reviewFlag = "LEGACY_TOTAL_MISMATCH"; // the old API trusted client totals
            note("orders whose total disagrees with their items (flagged)");
        }
        const legacyToken = sessions.get(String(order._id))?.token;
        if (!order.paymentToken && legacyToken) set.paymentToken = legacyToken;

        let status = order.status;
        const paid = set.paymentStatus === "PAID";
        if (status === "PAYMENT_SUBMITTED") status = paid ? "PREPARING" : "ACCEPTED";
        if (status === "ACCEPTED" && paid) status = "PAYMENT_VERIFIED";
        if (status === "CANCELLED" && paid) {
            status = "REFUND_PENDING";
            set.paymentStatus = "REFUND_PENDING";
        }
        // The old code allowed unpaid preparation; those need a person to look.
        if (["PREPARING", "READY"].includes(status) && !paid) {
            set.reviewFlag = "LEGACY_UNPAID_IN_KITCHEN";
            note("unpaid orders found in preparation (flagged)");
        }
        if (status === "ACCEPTED") set.paymentExpiresAt = new Date(Date.now() + windowMinutes * 60000);
        if (["PAYMENT_VERIFIED", "PREPARING", "READY"].includes(status)) set.pickupCode = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
        set.status = status;
        if (status !== order.status) note(`order status ${order.status} -> ${status}`);
        await update("orders", { _id: order._id }, { $set: set }, "orders upgraded");
    }

    // Old staff accounts could be self-registered with a public code or use a published
    // default password, so none of them is trusted. An admin provisions replacements.
    for await (const user of collection("users").find({ role: "staff", staffId: { $exists: false }, active: { $ne: false } })) {
        await update("users", { _id: user._id }, { $set: { active: false } }, "legacy staff accounts disabled");
    }
    const duplicateEmails = await collection("users").aggregate([
        { $match: { email: { $type: "string" } } },
        { $group: { _id: { $toLower: "$email" }, n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
    ]).toArray();
    if (duplicateEmails.length) throw new Error(`${duplicateEmails.length} email address(es) belong to more than one user. Resolve these by hand before migrating.`);

    const taken = new Set();
    for (const slot of await collection("slots").find({}).sort({ active: -1, order: 1, _id: 1 }).toArray()) {
        const canteen = slot.canteen || "ALL";
        const minutes = slot.minutes ?? labelToMinutes(slot.time);
        const key = `${canteen}|${minutes}`;
        if (minutes === null || taken.has(key)) {
            if (slot.active !== false || slot.minutes !== undefined) {
                await update("slots", { _id: slot._id }, { $set: { active: false }, $unset: { minutes: 1 } }, "unreadable or duplicate slots deactivated");
            }
            continue;
        }
        taken.add(key);
        if (slot.minutes === undefined || !slot.canteen || !slot.days) {
            await update("slots", { _id: slot._id }, { $set: { minutes, canteen, days: slot.days || ALL_DAYS } }, "slots upgraded");
        }
    }

    const settings = await collection("settings").findOne({ _id: "GLOBAL" });
    if (!settings?.windows) {
        note("ordering schedule initialised from the previous hardcoded windows");
        if (apply) {
            const canteen = { mode: "AUTO", message: "", operatingDays: ALL_DAYS };
            await collection("settings").updateOne(
                { _id: "GLOBAL" },
                {
                    $set: { windows: LEGACY_WINDOWS.map((w) => ({ ...w, days: ALL_DAYS })), canteens: { MAIN: canteen, SCAS: canteen }, holidays: [], closures: [], scheduleInfo: DEFAULT_SCHEDULE_INFO },
                    $setOnInsert: { overrideMode: "AUTO", message: "" },
                },
                { upsert: true }
            );
        }
    }

    // The old unique index on email rejects staff accounts that have no email.
    const userIndexes = await collection("users").indexes().catch(() => []);
    if (userIndexes.some((i) => i.name === "email_1")) {
        note("obsolete index users.email_1 replaced");
        if (apply) await collection("users").dropIndex("email_1");
    }
    if (apply) {
        // An index with the right key but other options blocks the one we need.
        for (const { model, collection: name, outdated } of await indexProblems()) {
            if (!outdated) continue;
            note(`outdated index ${name}.${outdated} replaced`);
            await model.collection.dropIndex(outdated);
        }
        for (const model of models()) await model.createIndexes();
        note("indexes ensured");
    }

    log(apply ? "Applied changes:" : "Dry run — nothing was written. Pending changes:");
    const entries = Object.entries(report);
    if (!entries.length) log("  none");
    for (const [key, n] of entries) log(`  ${key}: ${n}`);
    return report;
}

module.exports = migrate;

if (require.main === module) {
    main(async () => {
        const apply = process.argv.includes("--apply");
        const db = await connect();
        if (apply && !process.argv.includes("--skip-backup")) {
            const directory = timestampDir("pre-migration");
            await backup(db, directory);
            console.log(`Backup written to ${directory}`);
        }
        await migrate(db, { apply });
    });
}
