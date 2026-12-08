// Server-sent events. A stream carries no order data, only "something you can
// see has changed"; the page then reads it through the normal, authorised API.
const config = require("../config/env");
const feed = require("./changeFeed");
const { canteensOf } = require("../middleware/auth.middleware");

const PER_USER = { student: 4, staff: 30, admin: 30 }; // counters may share a login
const PING_MS = 15000; // keeps proxies from closing an idle connection
const LIFETIME_MS = 5 * 60000; // reconnecting re-checks the session
const STUDENT_DELAY_MS = 100;
const STAFF_DELAY_MS = 1000; // a busy counter gets at most one nudge a second
const RESYNC_SPREAD_MS = 3000;

const clients = new Set();
const byKey = new Map(); // "u:<user>" / "s:<student>" / "c:<canteen>" -> clients
let pinger = null;

const write = (client, event) => {
    // A phone that stopped reading is cut off rather than buffered for.
    if (client.res.writableLength > 16384) return close(client);
    client.res.write(`event: ${event}\ndata: {}\n\n`);
};

function close(client) {
    if (!clients.delete(client)) return;
    clearTimeout(client.pending);
    clearTimeout(client.lifetime);
    for (const key of client.keys) {
        const group = byKey.get(key);
        group?.delete(client);
        if (group && !group.size) byKey.delete(key);
    }
    if (!clients.size) {
        clearInterval(pinger);
        pinger = null;
    }
    client.res.end();
}

function nudge(client, delay) {
    if (client.pending) return;
    client.pending = setTimeout(() => {
        client.pending = null;
        if (clients.has(client)) write(client, "changed");
    }, delay);
    client.pending.unref();
}

function open(req, res) {
    if (!feed.healthy() || clients.size >= config.limits.maxStreams) {
        res.set("Retry-After", String(10 + Math.floor(Math.random() * 20)));
        return res.status(503).json({ message: "Live updates are unavailable; the page will check periodically.", code: "STREAM_UNAVAILABLE" });
    }
    const user = req.user;
    const watched = user.role === "student" ? [`s:${user._id}`] : canteensOf(user).map((c) => `c:${c}`);
    const keys = [`u:${user._id}`, ...watched];
    const client = { res, keys, userId: String(user._id), sessionId: String(req.session._id), delay: user.role === "student" ? STUDENT_DELAY_MS : STAFF_DELAY_MS, pending: null };

    const mine = byKey.get(`u:${user._id}`);
    if (mine && mine.size >= PER_USER[user.role]) close(mine.values().next().value);

    res.shouldKeepAlive = false; // ending a stream also ends its socket, so shutdown is quick
    res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform", // no-transform: proxies must not buffer to compress
        "X-Accel-Buffering": "no",
    });
    res.write("event: ready\ndata: {}\n\n");

    clients.add(client);
    for (const key of keys) {
        if (!byKey.has(key)) byKey.set(key, new Set());
        byKey.get(key).add(client);
    }
    client.lifetime = setTimeout(() => close(client), LIFETIME_MS * (0.8 + Math.random() * 0.4));
    client.lifetime.unref();
    if (!pinger) {
        pinger = setInterval(() => clients.forEach((c) => write(c, "ping")), PING_MS);
        pinger.unref();
    }
    res.once("close", () => close(client));
}

const closeAll = () => [...clients].forEach(close);

feed.events.on("change", (key) => {
    // Everyone at once would be a stampede: spread a full resync out.
    if (key === "*") return clients.forEach((c) => nudge(c, Math.random() * RESYNC_SPREAD_MS));
    byKey.get(key)?.forEach((c) => nudge(c, c.delay));
});
feed.events.on("revoked", (kind, id) => {
    const affected = kind === "user" ? [...(byKey.get(`u:${id}`) || [])] : [...clients].filter((c) => c.sessionId === id);
    affected.forEach(close);
});
feed.events.on("down", closeAll); // clients fall back to polling

module.exports = { open, closeAll, count: () => clients.size };
