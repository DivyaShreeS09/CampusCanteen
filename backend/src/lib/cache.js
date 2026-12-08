// Small in-process cache for public, read-heavy data. Writes on this instance
// invalidate immediately; the short TTL bounds staleness if several instances run.
const { sha256 } = require("./security");

const TTL_MS = 5000;
const store = new Map();
let generation = 0;

async function cached(key, load) {
    const hit = store.get(key);
    if (hit && hit.expires > Date.now()) return hit.promise;
    const startedAt = generation;
    const promise = load().then((value) => {
        const body = JSON.stringify(value);
        return { value, body, etag: `"${sha256(body).slice(0, 24)}"` };
    });
    store.set(key, { promise, expires: Date.now() + TTL_MS });
    promise.then(
        () => { if (startedAt !== generation) store.delete(key); },
        () => store.delete(key)
    );
    return promise;
}

function invalidate(prefix = "") {
    generation += 1;
    for (const key of store.keys()) if (key.startsWith(prefix)) store.delete(key);
}

/** Send a cached public representation, honouring If-None-Match. */
function sendPublic(req, res, entry) {
    res.set("Cache-Control", "public, max-age=0, must-revalidate");
    res.set("ETag", entry.etag);
    if (req.headers["if-none-match"] === entry.etag) return res.status(304).end();
    res.type("application/json").send(entry.body);
}

module.exports = { cached, invalidate, sendPublic };
