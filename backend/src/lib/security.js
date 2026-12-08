const crypto = require("crypto");
const os = require("os");
const { promisify } = require("util");
const compareLegacy = require("./legacyHash");
const config = require("../config/env");
const { HttpError } = require("./http");

const scrypt = promisify(crypto.scrypt);
// OWASP-listed scrypt profile (16 MiB). Runs on the libuv pool, not the event loop.
const N = 16384, R = 8, P = 5, KEYLEN = 64;

const safeEqual = (a, b) => {
    const x = Buffer.from(String(a ?? ""));
    const y = Buffer.from(String(b ?? ""));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const hmac = (secret, value) => crypto.createHmac("sha256", secret).update(value).digest("hex");
const keyedHash = (value) => hmac(config.appSecret, value);
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const randomDigits = (n) => String(crypto.randomInt(0, 10 ** n)).padStart(n, "0");

// Hashing shares libuv's small thread pool with the name lookups needed to reach
// Razorpay, the email service and the database, so it never gets the whole pool,
// nor every processor. Further hashing waits its turn.
const HASHERS = Math.max(1, Math.min((Number(process.env.UV_THREADPOOL_SIZE) || 4) - 1, os.availableParallelism() - 1));

/** Runs at most `places` pieces of work at once; the rest wait in order. */
function turns(places) {
    let taken = 0;
    const queue = [];
    return async (work) => {
        if (taken < places) taken += 1;
        else await new Promise((resolve) => queue.push(resolve));
        try {
            return await work();
        } finally {
            const next = queue.shift();
            if (next) next(); // hands its place straight on
            else taken -= 1;
        }
    };
}
const inTurn = turns(HASHERS);
const legacyInTurn = turns(1); // old hashes are all checked on one thread

/** The password was never compared, so nothing was learned about it. */
class NotChecked extends HttpError {
    constructor() {
        super(503, "Many people are signing in right now. Please try again in a few seconds.", "OVERLOADED");
    }
}

async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const key = await inTurn(() => scrypt(password, salt, KEYLEN, { N, r: R, p: P }));
    return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

/**
 * `gone`, when given, says whether whoever asked has stopped waiting. Their check is
 * then dropped when its turn comes, as is one that waited too long to be answered in
 * time: working through those would leave no time for anyone still waiting.
 */
async function verifyPassword(password, stored, gone) {
    if (!stored) return false;
    const asked = Date.now();
    const unlessTooLate = (work) => () => {
        if (gone && (gone() || Date.now() - asked > config.limits.passwordWaitMs)) throw new NotChecked();
        return work();
    };
    if (stored.startsWith("scrypt$")) {
        const [, n, r, p, salt, expected] = stored.split("$");
        const target = Buffer.from(expected, "base64");
        const key = await inTurn(unlessTooLate(() => scrypt(password, Buffer.from(salt, "base64"), target.length, { N: +n, r: +r, p: +p })));
        return crypto.timingSafeEqual(key, target);
    }
    return legacyInTurn(unlessTooLate(() => compareLegacy(password, stored))); // accounts from before; upgraded on next login
}

const needsRehash = (stored) => !stored.startsWith(`scrypt$${N}$${R}$${P}$`);

const COMMON = new Set(["password123", "1234567890", "qwerty12345", "campuscanteen1", "campuscanteen123", "canteen123", "admin12345", "welcome123"]);

/** Returns an explanation when the password is unacceptable, otherwise null. */
function passwordProblem(password, identifiers = []) {
    if (typeof password !== "string") return "Password is required";
    if (password.length < 10) return "Use at least 10 characters";
    if (password.length > 128) return "Use at most 128 characters";
    if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) return "Include at least one letter and one number";
    const lower = password.toLowerCase();
    if (COMMON.has(lower)) return "That password is too common";
    if (identifiers.map((id) => String(id || "").toLowerCase().split("@")[0]).some((id) => id.length >= 4 && lower.includes(id))) {
        return "Do not include your email or ID in the password";
    }
    return null;
}

// Satisfies the policy by construction (letters and digits, no ambiguous characters).
function temporaryPassword() {
    const letters = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ";
    const digits = "23456789";
    const all = letters + digits;
    const pick = (set) => set[crypto.randomInt(set.length)];
    const chars = [pick(letters), pick(digits), ...Array.from({ length: 12 }, () => pick(all))];
    for (let i = chars.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join("");
}

module.exports = { NotChecked, safeEqual, sha256, hmac, keyedHash, randomToken, randomDigits, hashPassword, verifyPassword, needsRehash, passwordProblem, temporaryPassword };
