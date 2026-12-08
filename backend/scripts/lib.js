// Shared helpers for operator scripts.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const { EJSON } = mongoose.mongo.BSON;

async function connect() {
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required");
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
    const db = mongoose.connection.db;
    // Name the target, never the credentials.
    console.log(`Connected to database "${db.databaseName}" on ${mongoose.connection.host}`);
    return db;
}

const isLocal = (uri) => /^mongodb:\/\/([^@/]*@)?(localhost|127\.0\.0\.1|\[::1\]|mongo)(:\d+)?([/,?]|$)/.test(uri || "");

async function backup(db, directory) {
    fs.mkdirSync(directory, { recursive: true });
    const manifest = {};
    for (const { name, type } of await db.listCollections().toArray()) {
        if (type === "view" || name.startsWith("system.")) continue;
        const file = fs.openSync(path.join(directory, `${name}.ndjson`), "w", 0o600);
        let count = 0;
        try {
            for await (const doc of db.collection(name).find({})) {
                fs.writeSync(file, EJSON.stringify(doc, { relaxed: false }) + "\n");
                count++;
            }
        } finally {
            fs.closeSync(file);
        }
        manifest[name] = { count, indexes: (await db.collection(name).indexes()).filter((i) => i.name !== "_id_") };
    }
    fs.writeFileSync(path.join(directory, "manifest.json"), EJSON.stringify(manifest, { relaxed: false }), { mode: 0o600 });
    return manifest;
}

async function restore(db, directory, { drop = false } = {}) {
    const manifest = EJSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
    const names = Object.keys(manifest);
    if (!drop) {
        for (const name of names) {
            if (await db.collection(name).estimatedDocumentCount()) {
                throw new Error(`Collection "${name}" is not empty. Restore into an empty database, or pass --drop to replace it.`);
            }
        }
    }
    for (const name of names) {
        const collection = db.collection(name);
        if (drop) await collection.drop().catch(() => {});
        const lines = fs.readFileSync(path.join(directory, `${name}.ndjson`), "utf8").split("\n").filter(Boolean);
        for (let i = 0; i < lines.length; i += 500) {
            await db.collection(name).insertMany(lines.slice(i, i + 500).map((l) => EJSON.parse(l, { relaxed: false })));
        }
        for (const { key, v, ns, ...options } of manifest[name].indexes) await db.collection(name).createIndex(key, options);
    }
    return names;
}

const timestampDir = (label) => path.join(__dirname, "..", "backups", `${new Date().toISOString().replace(/[:.]/g, "-")}${label ? "-" + label : ""}`);

function main(run) {
    run()
        .then(() => mongoose.disconnect())
        .catch(async (err) => {
            console.error(`Error: ${err.message}`);
            await mongoose.disconnect().catch(() => {});
            process.exit(1);
        });
}

module.exports = { connect, isLocal, backup, restore, timestampDir, main };
