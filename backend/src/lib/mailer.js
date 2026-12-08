// Email over HTTPS (Resend's API), because free hosts commonly block SMTP ports.
// Sends are queued in memory, paced to the provider's rate limit and retried.
// Nothing here can switch verification off: when mail cannot be sent, the
// request is refused instead.
const crypto = require("crypto");
const config = require("../config/env");
const logger = require("./logger");
const { HttpError } = require("./http");

const outbox = []; // used only by the "memory" provider (tests)
const queue = [];
const waiting = new Set(); // retry timers
const stats = { sent: 0, failed: 0, retried: 0, lastError: null };
let blockedUntil = 0;
let active = 0;
let ticker = null;

const MAX_ATTEMPTS = 4;
const MAX_CONCURRENT = 5;
const BLOCK_MS = { daily_quota_exceeded: 15 * 60000, monthly_quota_exceeded: 60 * 60000, credentials: 5 * 60000 };

const maxQueued = () => Math.max(50, config.mail.ratePerSecond * 120); // about two minutes of sending
const unavailable = (message, retryAfterSeconds) => new HttpError(503, message, "MAIL_UNAVAILABLE", { retryAfterSeconds });

/** Refuses up front, identically for every address, when mail cannot go out. */
function assertAvailable() {
    if (config.mail.provider === "none") {
        throw unavailable("Email delivery is not configured. Please contact the canteen office.");
    }
    if (Date.now() < blockedUntil) {
        throw unavailable("Email is temporarily unavailable. Please try again later.", Math.ceil((blockedUntil - Date.now()) / 1000));
    }
    if (queue.length >= maxQueued()) throw unavailable("Many people are asking for email right now. Try again in a few minutes.", 120);
}

/** Returns immediately, so response timing does not reveal whether an account exists. */
function send(to, subject, text, undelivered) {
    const message = { from: config.mail.from, to, subject, text };
    if (config.mail.provider === "memory") return void outbox.push(message);
    // Development only (rejected by config validation in production).
    if (config.mail.provider === "console") return void process.stdout.write(`\n--- mail to ${to}: ${subject} ---\n${text}\n---\n`);
    if (config.mail.provider !== "resend") return;
    // The same key on every retry means the provider delivers at most once.
    queue.push({ message, key: crypto.randomUUID(), attempts: 0, undelivered });
    run();
}

function run() {
    if (ticker || !queue.length) return;
    const tick = () => {
        if (!queue.length) {
            clearInterval(ticker);
            ticker = null;
        } else if (active < MAX_CONCURRENT) {
            deliver(queue.shift());
        }
    };
    ticker = setInterval(tick, Math.ceil(1000 / config.mail.ratePerSecond));
    tick();
}

async function post({ message, key }) {
    const res = await fetch(config.mail.apiUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.mail.apiKey}`, "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ from: message.from, to: [message.to], subject: message.subject, text: message.text }),
        signal: AbortSignal.timeout(config.mail.timeoutMs),
    });
    if (res.ok) return;
    const body = await res.json().catch(() => ({}));
    const error = new Error(`email provider answered ${res.status} ${body.name || ""}`.trim());
    error.status = res.status;
    error.reason = body.name;
    error.retryAfter = Number(res.headers.get("retry-after")) || 0;
    throw error;
}

async function deliver(job) {
    active += 1;
    job.attempts += 1;
    try {
        await post(job);
        stats.sent += 1;
    } catch (err) {
        handleFailure(job, err);
    } finally {
        active -= 1;
    }
}

/** Tells the sender that this message will never go out. */
function giveUp(job) {
    stats.failed += 1;
    job.undelivered?.().catch((err) => logger.error("could not record an unsent email", { error: err.message }));
}

function handleFailure(job, err) {
    stats.lastError = { at: new Date().toISOString(), status: err.status || null, reason: err.reason || err.name };
    const quota = err.status === 429 && String(err.reason).endsWith("quota_exceeded");
    if (quota || err.status === 401 || err.status === 403) {
        // Retrying cannot help. Stop accepting requests for a while, then probe again.
        blockedUntil = Date.now() + (BLOCK_MS[err.reason] || BLOCK_MS.credentials);
        [job, ...queue.splice(0)].forEach(giveUp);
        logger.error(quota ? "email quota exhausted" : "email provider refused the request", { status: err.status, reason: err.reason });
        return;
    }
    // Network trouble, timeouts, rate limiting and server errors are worth retrying.
    const retryable = !err.status || err.status >= 500 || err.status === 429 || err.reason === "concurrent_idempotent_requests";
    if (retryable && job.attempts < MAX_ATTEMPTS) {
        stats.retried += 1;
        const backoff = config.mail.retryBaseMs * 2 ** (job.attempts - 1) * (0.8 + Math.random() * 0.4);
        const timer = setTimeout(() => {
            waiting.delete(timer);
            queue.unshift(job);
            run();
        }, Math.max(backoff, Math.min(err.retryAfter || 0, 60) * 1000));
        timer.unref();
        waiting.add(timer);
        return;
    }
    giveUp(job);
    logger.error("email delivery failed", { status: err.status, reason: err.reason, error: err.message, attempts: job.attempts });
}

/** For graceful shutdown and tests: waits for queued mail, up to a limit. */
async function drain(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while ((queue.length || active || waiting.size) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

const status = () => ({
    provider: config.mail.provider,
    queued: queue.length + waiting.size,
    ...stats,
    blockedUntil: blockedUntil > Date.now() ? new Date(blockedUntil).toISOString() : null,
});

/** Tests only. */
function reset() {
    for (const timer of waiting) clearTimeout(timer);
    waiting.clear();
    queue.length = 0;
    outbox.length = 0;
    blockedUntil = 0;
    Object.assign(stats, { sent: 0, failed: 0, retried: 0, lastError: null });
}

module.exports = { send, assertAvailable, drain, status, reset, outbox };
