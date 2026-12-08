// Fills an isolated DEMONSTRATION database with fictional data:
//   node scripts/seed-demo.js [--out <file>]
// Creates the indexes, sample menus for both canteens, pickup times through the day,
// opens ordering, and creates one admin, one staff and one student account with new
// random passwords. The passwords are written to a file outside the repository and
// never printed. Running it again replaces the three passwords.
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { connect, main } = require("./lib");
const seed = require("./seed-dev");
const { models } = require("../src/config/indexes");
const { loadSettings } = require("../src/services/schedule");
const User = require("../src/models/User");
const Session = require("../src/models/Session");
const Settings = require("../src/models/Settings");
const Slot = require("../src/models/Slot");
const { hashPassword, temporaryPassword } = require("../src/lib/security");
const { toMinutes, minutesToLabel } = require("../src/lib/time");

// Added to the usual pickup times so that a demonstration works at any hour of the day.
const EXTRA_SLOT_TIMES = [
    "09:00", "09:30", "10:00", "10:30", "12:45", "13:00",
    "14:45", "15:00", "15:30", "16:00", "16:30", "17:00", "17:30",
    "18:00", "18:30", "19:00", "19:30", "20:00", "20:30", "21:00",
    "21:30", "22:00", "22:30", "23:00", "23:30",
];

// The sign-in names carry a random part: this file is public, and anyone who knew a
// name could lock that account for a while with wrong passwords.
const ACCOUNTS = [
    { label: "Admin", role: "admin", name: "Demo Administrator", staffId: (part) => `DEMO-ADMIN-${part.toUpperCase()}` },
    { label: "Staff", role: "staff", name: "Demo Canteen Staff", staffId: (part) => `DEMO-STAFF-${part.toUpperCase()}`, canteens: ["MAIN", "SCAS"], permissions: [...User.PERMISSIONS] },
    // example.com is reserved: no email can ever be delivered to it.
    { label: "Student", role: "student", name: "Demo Student", email: (part) => `demo.student.${part}@example.com` },
];

async function seedDemo(db, outFile) {
    if (!/demo/i.test(db.databaseName)) {
        throw new Error(`Refusing: the database is "${db.databaseName}". This script writes only to a database with "demo" in its name.`);
    }
    const target = path.resolve(outFile);
    const fromRepository = path.relative(path.resolve(__dirname, "..", ".."), target);
    if (!fromRepository.startsWith("..") && !path.isAbsolute(fromRepository)) {
        throw new Error("Refusing to write passwords inside the repository. Choose a file outside it.");
    }

    for (const model of models()) await model.createIndexes();
    await seed();
    for (const time of EXTRA_SLOT_TIMES) {
        const minutes = toMinutes(time);
        await Slot.updateOne({ canteen: "ALL", minutes }, { $setOnInsert: { time: minutesToLabel(minutes), order: minutes } }, { upsert: true });
    }
    await loadSettings();
    await Settings.updateOne({ _id: "GLOBAL" }, { $set: { overrideMode: "OPEN" } });

    const lines = ["CampusCanteen - demonstration sign-ins. Private: do not commit, email or screenshot.", ""];
    for (const { label, email, staffId, ...account } of ACCOUNTS) {
        const field = email ? "email" : "staffId";
        const existing = await User.findOne({ role: account.role, name: account.name }).lean();
        // Running again keeps the sign-in name and replaces only the password.
        const identifier = existing?.[field] || (email || staffId)(crypto.randomBytes(3).toString("hex"));
        const password = temporaryPassword();
        const user = await User.findOneAndUpdate(
            { [field]: identifier },
            { $set: { ...account, [field]: identifier, password: await hashPassword(password), active: true, mustChangePassword: false, ...(email ? { emailVerifiedAt: new Date() } : {}) } },
            { upsert: true, new: true }
        ).lean();
        await Session.deleteMany({ user: user._id });
        lines.push(`${label}`, `  sign in with: ${identifier}`, `  password:     ${password}`, "");
    }
    fs.writeFileSync(target, lines.join(os.EOL), { mode: 0o600 });
    console.log("Menus, pickup times and three demonstration accounts are ready. Ordering is switched to Open.");
    console.log(`Sign-in details written to ${target}`);
}

module.exports = seedDemo;

if (require.main === module) {
    main(async () => {
        const at = process.argv.indexOf("--out");
        const outFile = (at > -1 && process.argv[at + 1]) || path.join(os.homedir(), "campuscanteen-demo-logins.txt");
        await seedDemo(await connect(), outFile);
    });
}
