const cookie = require("cookie");
const config = require("../config/env");
const Session = require("../models/Session");
const User = require("../models/User");
const feed = require("./changeFeed");
const { sha256, randomToken } = require("../lib/security");

// `__Host-` pins the cookie to this host over HTTPS; plain name for local http.
const COOKIE = config.isProd ? "__Host-sc_session" : "sc_session";
const LIFETIME_HOURS = { student: 7 * 24, staff: 12, admin: 8 };

const cookieOptions = (maxAge) => ({ httpOnly: true, secure: config.isProd, sameSite: "lax", path: "/", maxAge });

// A cache so that polling does not look up the session and user every time.
// Only reads use it; anything that changes data checks the database. Entries are
// dropped at once on logout, revocation or account changes (here, or on another
// instance via the change feed), and it is bypassed whenever the feed is down.
const CACHE_MS = 5 * 60000; // bounds staleness even if an event were ever missed
const CACHE_MAX = 20000;
const cache = new Map(); // token hash -> { session, user, until }
const index = new Map(); // "user:id" / "session:id" -> token hashes, so dropping is cheap
const revokedAt = new Map(); // "u:id" / "s:id" -> sequence number
let sequence = 0;
let floor = 0;

const indexKeys = (entry) => [`user:${entry.user._id}`, `session:${entry.session._id}`];

function drop(hash) {
    const entry = cache.get(hash);
    if (!entry) return;
    cache.delete(hash);
    for (const key of indexKeys(entry)) {
        const hashes = index.get(key);
        hashes?.delete(hash);
        if (hashes && !hashes.size) index.delete(key);
    }
}

function remember(hash, entry) {
    if (cache.size >= CACHE_MAX) clearCache();
    drop(hash);
    cache.set(hash, entry);
    for (const key of indexKeys(entry)) {
        if (!index.has(key)) index.set(key, new Set());
        index.get(key).add(hash);
    }
}

function clearCache() {
    cache.clear();
    index.clear();
    revokedAt.clear();
    floor = ++sequence; // lookups already in progress must not be cached
}

/** `kind` is "user" or "session". */
function forget(kind, id) {
    const target = String(id);
    if (revokedAt.size >= CACHE_MAX) clearCache();
    revokedAt.set(`${kind}:${target}`, ++sequence);
    for (const hash of [...(index.get(`${kind}:${target}`) || [])]) drop(hash);
    feed.events.emit("revoked", kind, target);
}

feed.events.on("user", (id) => forget("user", id));
feed.events.on("session", (id) => forget("session", id));
feed.events.on("down", clearCache);

async function create(res, user) {
    const token = randomToken();
    const hours = LIFETIME_HOURS[user.role] || 12;
    const session = await Session.create({
        tokenHash: sha256(token),
        user: user._id,
        csrfToken: randomToken(24),
        expiresAt: new Date(Date.now() + hours * 3600 * 1000),
    });
    res.append("Set-Cookie", cookie.serialize(COOKIE, token, cookieOptions(hours * 3600)));
    return session;
}

const readToken = (req) => cookie.parse(req.headers.cookie || "")[COOKIE];

async function load(req, { cached = false } = {}) {
    const token = readToken(req);
    if (!token) return null;
    const hash = sha256(token);
    if (cached && feed.healthy()) {
        const hit = cache.get(hash);
        if (hit && hit.until > Date.now()) return hit;
    }
    const started = sequence;
    const session = await Session.findOne({ tokenHash: hash, expiresAt: { $gt: new Date() } }).lean();
    if (!session) return null;
    const user = await User.findById(session.user).lean();
    if (!user || user.active === false) return null;
    const found = { session, user, until: Math.min(Date.now() + CACHE_MS, session.expiresAt.getTime()) };
    const untouched = started >= floor && !(revokedAt.get(`user:${user._id}`) > started) && !(revokedAt.get(`session:${session._id}`) > started);
    if (feed.healthy() && untouched) remember(hash, found);
    return found;
}

async function destroy(req, res) {
    const token = readToken(req);
    if (token) {
        const removed = await Session.findOneAndDelete({ tokenHash: sha256(token) }).lean();
        if (removed) forget("session", removed._id);
    }
    res.append("Set-Cookie", cookie.serialize(COOKIE, "", cookieOptions(0)));
}

async function revokeAll(userId) {
    const result = await Session.deleteMany({ user: userId });
    forget("user", userId);
    return result;
}

module.exports = { create, load, destroy, revokeAll, forget };
