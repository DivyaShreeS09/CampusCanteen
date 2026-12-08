// The email provider is a local stand-in for Resend's HTTP API. Nothing is sent.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { execFileSync } = require("child_process");
// One proxy hop, as in production, so a test can act from several networks.
process.env.TRUST_PROXY_HOPS = "1";
const h = require("./helpers");
const User = require("../src/models/User");
const MailThrottle = require("../src/models/MailThrottle");
const mailer = require("../src/lib/mailer");
const config = require("../src/config/env");
const security = require("../src/lib/security");
const { ipKeyGenerator } = require("express-rate-limit");

const original = { ...config.mail };
let provider;
let calls = [];
let script = []; // queued responses; empty means success

before(async () => {
    await h.start();
    provider = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => { raw += chunk; });
        req.on("end", () => {
            calls.push({ headers: req.headers, body: JSON.parse(raw) });
            const next = script.shift() || { status: 200, body: { id: "email_1" } };
            res.writeHead(next.status, { "Content-Type": "application/json", ...next.headers });
            res.end(JSON.stringify(next.body || {}));
        });
    });
    await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
});

after(async () => {
    Object.assign(config.mail, original);
    provider.close();
    await h.stop();
});

beforeEach(async () => {
    await h.reset();
    calls = [];
    script = [];
    Object.assign(config.mail, {
        provider: "resend", apiKey: "re_test_not_a_real_key", from: "Canteen <no-reply@example.edu>",
        apiUrl: `http://127.0.0.1:${provider.address().port}/emails`, ratePerSecond: 200, retryBaseMs: 5, timeoutMs: 500,
    });
});

const start = (email, path = "register/start") => h.client().post(`/api/auth/${path}`, { email });
const codeIn = (call) => call.body.text.match(/\b\d{6}\b/)[0];
const complete = (email, code) => h.client().post("/api/auth/register/complete", { email, code, name: "Mail User", password: h.PASSWORD });
/** Moves the cooldown clock back instead of waiting a minute. */
const skipCooldown = () => MailThrottle.updateMany({}, { $set: { lastAt: new Date(Date.now() - 61000) } });

test("codes are sent over the HTTPS API and an account needs the delivered code", async () => {
    const res = await start("mail@example.edu");
    assert.deepEqual([res.status, res.body.retryAfterSeconds], [202, 60]);
    await mailer.drain();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.authorization, "Bearer re_test_not_a_real_key");
    assert.ok(calls[0].headers["idempotency-key"]);
    assert.deepEqual(calls[0].body.to, ["mail@example.edu"]);
    assert.equal(calls[0].body.from, "Canteen <no-reply@example.edu>");
    assert.equal((await complete("mail@example.edu", "000000")).status, codeIn(calls[0]) === "000000" ? 201 : 400);
    assert.equal((await complete("mail@example.edu", codeIn(calls[0]))).status, 201);
});

test("temporary failures are retried with the same idempotency key", async () => {
    script = [
        { status: 500, body: { name: "application_error" } },
        { status: 429, body: { name: "rate_limit_exceeded" }, headers: { "Retry-After": "0" } },
    ];
    await start("retry@example.edu");
    await mailer.drain();
    assert.equal(calls.length, 3);
    assert.equal(new Set(calls.map((c) => c.headers["idempotency-key"])).size, 1);
    assert.deepEqual([mailer.status().sent, mailer.status().retried, mailer.status().failed], [1, 2, 0]);
});

test("a hanging provider is timed out and retried a bounded number of times", async () => {
    config.mail.timeoutMs = 40;
    const hang = http.createServer(() => {});
    await new Promise((resolve) => hang.listen(0, "127.0.0.1", resolve));
    config.mail.apiUrl = `http://127.0.0.1:${hang.address().port}/emails`;
    try {
        assert.equal((await start("slow@example.edu")).status, 202);
        await mailer.drain(5000);
        assert.deepEqual([mailer.status().retried, mailer.status().failed, mailer.status().queued], [3, 1, 0]);
    } finally {
        hang.closeAllConnections();
        hang.close();
    }
});

test("a rejected message is not retried and the user can ask again after the cooldown", async () => {
    script = [{ status: 422, body: { name: "invalid_parameter" } }];
    await start("bad@example.edu");
    await mailer.drain();
    assert.equal(calls.length, 1);
    assert.equal(mailer.status().failed, 1);
    await skipCooldown();
    assert.equal((await start("bad@example.edu")).status, 202);
    await mailer.drain();
    assert.equal((await complete("bad@example.edu", codeIn(calls[1]))).status, 201);
});

test("an exhausted quota refuses new requests identically, without skipping verification", async () => {
    const student = await h.as("student");
    script = [{ status: 429, body: { name: "daily_quota_exceeded" } }];
    await start("first@example.edu");
    await mailer.drain();
    assert.equal(calls.length, 1, "retrying cannot help");

    const known = await start(student.user.email, "forgot-password");
    const unknown = await start("nobody@example.edu", "forgot-password");
    const register = await start("second@example.edu");
    for (const res of [known, unknown, register]) {
        assert.equal(res.status, 503);
        assert.equal(res.body.code, "MAIL_UNAVAILABLE");
        assert.ok(res.body.details.retryAfterSeconds > 0);
    }
    assert.deepEqual(known.body.message, unknown.body.message);
    assert.ok(mailer.status().blockedUntil);
    assert.equal((await complete("second@example.edu", "123456")).status, 400);
    assert.equal(await User.countDocuments({ email: "second@example.edu" }), 0);
});

test("resend has a cooldown and a daily cap that do not reveal accounts", async () => {
    const student = await h.as("student");
    for (const address of [student.user.email, "ghost@example.edu"]) {
        assert.equal((await start(address, "forgot-password")).status, 202);
        const soon = await start(address, "forgot-password");
        assert.deepEqual([soon.status, soon.body.code], [429, "MAIL_COOLDOWN"]);
        assert.ok(soon.body.details.retryAfterSeconds > 0 && soon.body.details.retryAfterSeconds <= 60);
    }
    for (let sent = 1; sent < 8; sent++) {
        await skipCooldown();
        assert.equal((await start("ghost@example.edu", "forgot-password")).status, 202, `send ${sent + 1}`);
    }
    await skipCooldown();
    const capped = await start("ghost@example.edu", "forgot-password");
    assert.equal(capped.status, 429);
    assert.match(capped.body.message, /tomorrow/);
});

test("simultaneous requests send one email, and only the newest code works", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => start("many@example.edu")));
    assert.equal(results.filter((r) => r.status === 202).length, 1);
    await mailer.drain();
    assert.equal(calls.length, 1);
    await skipCooldown();
    await start("many@example.edu");
    await mailer.drain();
    const [older, newer] = calls.map(codeIn);
    if (older !== newer) assert.equal((await complete("many@example.edu", older)).status, 400);
    assert.equal((await complete("many@example.edu", newer)).status, 201);
});

test("without a configured provider, registration and recovery are refused", async () => {
    config.mail.provider = "none";
    for (const path of ["register/start", "forgot-password"]) {
        const res = await start("none@example.edu", path);
        assert.deepEqual([res.status, res.body.code], [503, "MAIL_UNAVAILABLE"]);
    }
    assert.equal(calls.length, 0);
});

test("production refuses incomplete or unsafe email settings", () => {
    const problems = (mail) => JSON.parse(execFileSync(process.execPath, ["-e", "console.log(JSON.stringify(require('./src/config/env').validate()))"], {
        cwd: `${__dirname}/..`,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: "production", ...mail },
    }).toString()).filter((p) => /MAIL|RESEND/.test(p)).join("\n");

    assert.match(problems({ MAIL_PROVIDER: "console" }), /forbidden in production/);
    assert.match(problems({ MAIL_PROVIDER: "resend" }), /RESEND_API_KEY[\s\S]*MAIL_FROM/);
    assert.match(problems({ RESEND_API_KEY: "re_x", MAIL_FROM: "Canteen <onboarding@resend.dev>" }), /verified domain/);
    assert.match(problems({ RESEND_API_KEY: "re_x", MAIL_FROM: "a@example.edu", MAIL_API_URL: "http://mail.example" }), /https/);
    assert.equal(problems({ RESEND_API_KEY: "re_x", MAIL_FROM: "Canteen <no-reply@example.edu>" }), "");
});

test("quota exhaustion loses no account, and sign-up works again once the quota returns", async () => {
    const existing = await h.as("student");
    await start("registered@example.edu");
    await mailer.drain();
    assert.equal((await complete("registered@example.edu", codeIn(calls[0]))).status, 201);
    const accounts = await User.countDocuments();

    // Accepted, but the provider then says the day's allowance is used up.
    script = [{ status: 429, body: { name: "daily_quota_exceeded" } }];
    assert.equal((await start("waiting@example.edu")).status, 202);
    await mailer.drain();
    assert.equal((await start("later@example.edu")).status, 503);

    // Existing accounts are unaffected while email is unavailable.
    const login = await h.client().post("/api/auth/login", { identifier: "registered@example.edu", password: h.PASSWORD });
    assert.equal(login.status, 200);
    assert.equal((await existing.get("/api/orders/my")).status, 200);
    assert.equal(await User.countDocuments(), accounts);

    await skipCooldown();
    const realNow = Date.now;
    Date.now = () => realNow() + 16 * 60000; // past the pause that follows a daily quota error
    try {
        for (const address of ["waiting@example.edu", "later@example.edu"]) {
            assert.equal((await start(address)).status, 202, address);
            await mailer.drain();
            assert.equal((await complete(address, codeIn(calls.at(-1)))).status, 201, address);
        }
        assert.equal((await start("registered@example.edu", "forgot-password")).status, 202);
        await mailer.drain();
        const reset = await h.client().post("/api/auth/reset-password", { email: "registered@example.edu", code: codeIn(calls.at(-1)), password: "Another-horse-42" });
        assert.equal(reset.status, 200);
        assert.equal(mailer.status().blockedUntil, null);
    } finally {
        Date.now = realNow;
    }
    assert.equal(await User.countDocuments(), accounts + 2);
});

test("there is no limit on how many students can register", async () => {
    // Far beyond the free plan's daily allowance and the unused-code allowance,
    // all from one address, as on a campus network.
    for (let i = 0; i < 150; i++) {
        const address = `cohort${i}@example.edu`;
        assert.equal((await start(address)).status, 202, `student ${i}`);
        await mailer.drain();
        assert.equal((await complete(address, codeIn(calls.at(-1)))).status, 201, `student ${i}`);
    }
    assert.equal(await User.countDocuments({ role: "student" }), 150);
    assert.ok(config.limits.mailRequestsPerIpPerHour >= 5000);
});

const from = (ip) => ({
    send: (email, path = "register/start") => h.client().post(`/api/auth/${path}`, { email }, { "X-Forwarded-For": ip }),
});

test("one network cannot spend the email quota on addresses nobody reads", async () => {
    const limit = config.limits.unusedCodesPerNetwork;
    assert.ok(limit > 0 && limit < 100, "below the free plan's daily allowance");
    const attacker = from("203.0.113.7");
    // All at once, each to a different address: exactly the allowance gets through.
    const results = await Promise.all(Array.from({ length: limit + 40 }, (_, i) => attacker.send(`made-up${i}@example.edu`)));
    assert.deepEqual([results.filter((r) => r.status === 202).length, results.filter((r) => r.body.code === "MAIL_NETWORK_LIMIT").length], [limit, 40]);
    await mailer.drain(10000);
    assert.equal(calls.length, limit);

    // The refusal does not depend on whether the address has an account.
    const student = await h.as("student");
    const known = await attacker.send(student.user.email, "forgot-password");
    const unknown = await attacker.send("nobody@example.edu", "forgot-password");
    assert.deepEqual([known.status, known.body.code, known.body.message], [unknown.status, unknown.body.code, unknown.body.message]);
    assert.ok(known.body.details.retryAfterSeconds > 3600);

    // Everybody else is unaffected.
    assert.equal((await from("198.51.100.9").send("honest@example.edu")).status, 202);
});

test("using a code returns the allowance, and unsent email is not counted", async () => {
    const original = config.limits.unusedCodesPerNetwork;
    config.limits.unusedCodesPerNetwork = 2;
    try {
        const campus = from("203.0.113.50");
        assert.equal((await campus.send("one@example.edu")).status, 202);
        // A repeat refused by the address cooldown costs the network nothing.
        assert.equal((await campus.send("one@example.edu")).body.code, "MAIL_COOLDOWN");
        assert.equal((await campus.send("two@example.edu")).status, 202);
        assert.equal((await campus.send("three@example.edu")).body.code, "MAIL_NETWORK_LIMIT");

        await mailer.drain();
        assert.equal((await complete("one@example.edu", codeIn(calls[0]))).status, 201);
        assert.equal((await campus.send("three@example.edu")).status, 202);
        await mailer.drain();

        // The provider refuses to send: nothing was spent, so nothing is charged.
        assert.equal((await complete("two@example.edu", codeIn(calls[1]))).status, 201);
        script = [{ status: 422, body: { name: "invalid_parameter" } }];
        assert.equal((await campus.send("refused@example.edu")).status, 202);
        await mailer.drain();
        const network = security.keyedHash(`mail-network:${ipKeyGenerator("203.0.113.50")}`);
        await h.eventually(async () => (await MailThrottle.findById(network).lean()).count === 1);
        assert.equal((await campus.send("after@example.edu")).status, 202);
    } finally {
        config.limits.unusedCodesPerNetwork = original;
    }
});

// Not prevented: enough different networks can still use up the day's quota.
// This shows what that costs, and what it cannot do.
test("an attack from many networks can exhaust the quota but nothing else", async () => {
    const student = await h.as("student");
    const accounts = await User.countDocuments();
    const allowance = 100; // the free plan, per day
    script = [
        ...Array.from({ length: allowance }, () => ({ status: 200, body: { id: "email" } })),
        ...Array.from({ length: 400 }, () => ({ status: 429, body: { name: "daily_quota_exceeded" } })),
    ];
    const attack = (i) => from(`10.${Math.floor(i / 250)}.${i % 250}.7`).send(`target${i}@example.edu`);
    const first = [];
    for (let i = 0; i < 300; i += 10) {
        first.push(...(await Promise.all(Array.from({ length: 10 }, (_, k) => attack(i + k)))));
        await mailer.drain();
    }
    assert.equal(first.filter((r) => r.status === 202).length >= allowance, true, "the quota can be used up");
    assert.ok(first.some((r) => r.status === 503), "then requests are refused");
    assert.ok(calls.length < allowance + 20, `the provider is left alone once it says no (${calls.length} calls)`);

    // Refused requests write nothing.
    const rows = await MailThrottle.countDocuments();
    assert.equal((await attack(900)).body.code, "MAIL_UNAVAILABLE");
    assert.equal(await MailThrottle.countDocuments(), rows);

    // No account appears without its code, and people who have accounts carry on.
    assert.equal(await User.countDocuments(), accounts);
    assert.equal((await complete("target0@example.edu", "000000")).status, 400);
    assert.equal((await h.client().post("/api/auth/login", { identifier: student.user.email, password: h.PASSWORD })).status, 200);
    assert.equal((await student.get("/api/orders/my")).status, 200);
    assert.equal((await start(student.user.email, "forgot-password")).body.code, "MAIL_UNAVAILABLE", "recovery waits; it is never skipped");
});
