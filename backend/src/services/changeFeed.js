// One MongoDB change stream per server instance. It sees every write, whichever
// code path, instance or script made it, and turns it into:
//   - a version per student and per canteen, so an unchanged poll is answered
//     from memory without querying the database;
//   - events that push live updates and drop cached sessions.
// Whenever the stream is not healthy, `version()` returns null and callers read
// the database as if none of this existed.
const crypto = require("crypto");
const { EventEmitter } = require("events");
const mongoose = require("mongoose");
const logger = require("../lib/logger");
const { sha256 } = require("../lib/security");

const MAX_AWAIT_MS = 2000; // idle wait per round trip; changes are delivered at once
const STALE_MS = 10000;
const PIPELINE = [
    {
        $match: {
            $or: [
                { "ns.coll": { $in: ["orders", "users"] } },
                { "ns.coll": "sessions", operationType: { $ne: "insert" } },
            ],
        },
    },
    // Nothing sensitive (such as password hashes) leaves the database.
    { $project: { operationType: 1, ns: 1, documentKey: 1, "fullDocument.student": 1, "fullDocument.canteen": 1 } },
];

const events = new EventEmitter();
events.setMaxListeners(0);
const versions = new Map();
let epoch = "";
let up = false;
let lastBeat = 0;
let running = false;
let stream = null;
let loop = Promise.resolve();
let wake = () => {};

const newEpoch = () => {
    epoch = crypto.randomBytes(6).toString("hex");
    versions.clear();
};

const healthy = () => up && mongoose.connection.readyState === 1 && Date.now() - lastBeat < STALE_MS;

/** An ETag covering everything under `keys`, or null when changes cannot be tracked. */
function version(keys) {
    if (!healthy()) return null;
    return `"${epoch}.${sha256(keys.join()).slice(0, 10)}.${keys.map((k) => versions.get(k) || 0).join(".")}"`;
}

function bump(key) {
    versions.set(key, (versions.get(key) || 0) + 1);
    events.emit("change", key);
}

function apply(change) {
    const collection = change.ns?.coll;
    if (collection === "orders") {
        const order = change.fullDocument;
        if (!order?.student) {
            // Deleted: we no longer know whose it was, so everything is suspect.
            newEpoch();
            return void events.emit("change", "*");
        }
        bump(`s:${order.student}`);
        bump(`c:${order.canteen}`);
    } else if (collection === "users") {
        events.emit("user", String(change.documentKey._id));
    } else if (collection === "sessions") {
        events.emit("session", String(change.documentKey._id));
    }
}

function down() {
    if (!up) return;
    up = false;
    newEpoch();
    events.emit("down");
}

const pause = (ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    wake = () => { clearTimeout(timer); resolve(); };
});

async function follow(onUp) {
    let delay = 500;
    while (running) {
        try {
            stream = mongoose.connection.db.watch(PIPELINE, { fullDocument: "updateLookup", maxAwaitTimeMS: MAX_AWAIT_MS });
            while (running) {
                const change = await stream.tryNext();
                if (stream.closed) throw new Error("change stream closed");
                lastBeat = Date.now();
                if (!up) {
                    newEpoch(); // anything issued before this point may be stale
                    up = true;
                    delay = 500;
                    onUp();
                }
                if (change) apply(change);
            }
        } catch (err) {
            if (running) logger.warn("live updates interrupted; falling back to direct reads", { error: err.message });
        } finally {
            down();
            await stream?.close().catch(() => {});
        }
        if (running) {
            await pause(delay);
            delay = Math.min(delay * 2, 15000);
        }
    }
}

/** Resolves once changes are being tracked, or after `timeoutMs` (it keeps trying). */
function start(timeoutMs = 10000) {
    if (running) return Promise.resolve();
    running = true;
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref();
        loop = follow(() => { clearTimeout(timer); resolve(); });
    });
}

async function stop() {
    running = false;
    down();
    wake();
    await stream?.close().catch(() => {});
    await loop;
}

module.exports = { start, stop, healthy, version, events };
