// A poll that carries the version it already has is answered from memory when
// nothing it covers has changed: no database query at all.
const feed = require("./changeFeed");

/** Call before querying. Returns true when it has already answered 304. */
function unchanged(req, res, keys) {
    const tag = feed.version(keys);
    if (!tag) return false;
    // Set before the query: a change during it only causes one extra refresh.
    res.set("ETag", tag);
    if (req.headers["if-none-match"] !== tag || req.headers["x-refresh"]) return false;
    res.status(304).end();
    return true;
}

const results = new Map(); // name + version -> promise

const lanes = new Map(); // name -> { running, next }

/**
 * A result from a query that starts after this call, shared by everyone who is
 * waiting for it: at most one running and one queued, however many ask.
 */
function startingNow(name, load) {
    const lane = lanes.get(name) || { running: Promise.resolve(), next: null };
    lanes.set(name, lane);
    lane.next ||= lane.running.catch(() => {}).then(() => {
        lane.next = null;
        lane.running = Promise.resolve(load());
        return lane.running;
    });
    return lane.next;
}

/** One query per version of the data, however many screens ask for it. */
function sharedByVersion(req, name, keys, load) {
    // Asked because of a pushed change: this instance's version may not include it yet.
    if (req.headers["x-refresh"]) return startingNow(`${name}:${keys.join()}`, load);
    const tag = feed.version(keys);
    if (!tag) return load();
    const key = name + tag;
    if (!results.has(key)) {
        if (results.size >= 100) results.clear();
        // A real promise: a Mongoose query would otherwise run again on every await.
        const result = Promise.resolve(load());
        results.set(key, result);
        result.catch(() => results.delete(key));
    }
    return results.get(key);
}

const studentKeys = (user) => [`s:${user._id}`];
const canteenKeys = (canteens) => canteens.map((c) => `c:${c}`);

module.exports = { unchanged, sharedByVersion, studentKeys, canteenKeys };
