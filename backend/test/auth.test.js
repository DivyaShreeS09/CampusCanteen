const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const h = require("./helpers");
const User = require("../src/models/User");
const Session = require("../src/models/Session");
const AuditLog = require("../src/models/AuditLog");
const LoginAttempt = require("../src/models/LoginAttempt");
const OneTimeCode = require("../src/models/OneTimeCode");
const MailThrottle = require("../src/models/MailThrottle");
const mailer = require("../src/lib/mailer");
const security = require("../src/lib/security");
const dns = require("dns");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const config = require("../src/config/env");

before(h.start);
after(h.stop);
beforeEach(async () => { await h.reset(); mailer.outbox.length = 0; });

const codeFor = (email) => mailer.outbox.filter((m) => m.to === email).at(-1).text.match(/\b\d{6}\b/)[0];

async function register(email = "asha@example.edu", password = h.PASSWORD) {
    const c = h.client();
    assert.equal((await c.post("/api/auth/register/start", { email })).status, 202);
    const res = await c.post("/api/auth/register/complete", { email, code: codeFor(email), name: "Asha", password });
    return { c, res };
}

test("student registers only after proving the mailbox, then signs in", async () => {
    const { c, res } = await register();
    assert.equal(res.status, 201);
    assert.equal(res.body.user.role, "student");
    assert.match(res.setCookie, /HttpOnly/);
    assert.match(res.setCookie, /SameSite=Lax/);
    assert.equal(res.body.token, undefined, "no bearer token is ever returned");
    assert.equal((await c.get("/api/auth/me")).body.user.email, "asha@example.edu");

    const again = h.client();
    assert.equal((await again.post("/api/auth/login", { identifier: "ASHA@example.edu", password: h.PASSWORD })).status, 200);
});

test("wrong or reused codes cannot create an account, and guesses are limited", async () => {
    const c = h.client();
    await c.post("/api/auth/register/start", { email: "b@example.edu" });
    const code = codeFor("b@example.edu");
    const wrong = code === "000000" ? "111111" : "000000";
    const body = { email: "b@example.edu", name: "Bala", password: h.PASSWORD };
    for (let i = 0; i < 5; i++) assert.equal((await c.post("/api/auth/register/complete", { ...body, code: wrong })).status, 400);
    assert.equal((await c.post("/api/auth/register/complete", { ...body, code })).status, 400, "locked after five guesses");
    assert.equal(await User.countDocuments(), 0);
});

test("public registration cannot create staff or admin accounts", async () => {
    const c = h.client();
    await c.post("/api/auth/register/start", { email: "x@example.edu" });
    const res = await c.post("/api/auth/register/complete", { email: "x@example.edu", code: codeFor("x@example.edu"), name: "Xi", password: h.PASSWORD, role: "staff", staffCode: "STAFF2024" });
    assert.equal(res.status, 400);
    assert.equal((await c.post("/api/auth/register", { name: "n", email: "y@example.edu", password: h.PASSWORD, role: "staff" })).status, 404);
    assert.equal(await User.countDocuments(), 0);
});

test("registration does not reveal existing accounts and honours the configured domain", async () => {
    await register("known@example.edu");
    await MailThrottle.deleteMany({}); // past the resend cooldown
    const known = await h.client().post("/api/auth/register/start", { email: "known@example.edu" });
    const unknown = await h.client().post("/api/auth/register/start", { email: "new@example.edu" });
    assert.deepEqual([known.status, known.body], [unknown.status, unknown.body]);
    // Asking again is refused in exactly the same way for both.
    const again = await Promise.all(["known@example.edu", "new@example.edu"].map((email) => h.client().post("/api/auth/register/start", { email })));
    assert.deepEqual(again.map((r) => [r.status, r.body.code]), [[429, "MAIL_COOLDOWN"], [429, "MAIL_COOLDOWN"]]);

    config.studentEmailDomains.push("uni.ac.in");
    try {
        assert.equal((await h.client().post("/api/auth/register/start", { email: "a@gmail.com" })).body.code, "EMAIL_DOMAIN");
        assert.equal((await h.client().post("/api/auth/register/start", { email: "a@uni.ac.in" })).status, 202);
    } finally {
        config.studentEmailDomains.length = 0;
    }
});

test("weak passwords are rejected by the server", async () => {
    for (const password of ["short1a", "onlyletterslong", "1234567890", "password123", "asha-12345678"]) {
        const { res } = await register("asha@example.edu", password);
        assert.equal(res.body.code, "WEAK_PASSWORD", password);
        await Promise.all([OneTimeCode.deleteMany({}), MailThrottle.deleteMany({})]);
    }
});

test("login failures are indistinguishable and throttled per account", async () => {
    const student = await h.as("student");
    const wrong = await h.client().post("/api/auth/login", { identifier: student.user.email, password: "nope-nope-1" });
    const missing = await h.client().post("/api/auth/login", { identifier: "ghost@example.edu", password: "nope-nope-1" });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.body, missing.body);

    for (let i = 0; i < 8; i++) await h.client().post("/api/auth/login", { identifier: student.user.email, password: "nope-nope-1" });
    const locked = await h.client().post("/api/auth/login", { identifier: student.user.email, password: h.PASSWORD });
    assert.equal(locked.status, 429);
    // Other students behind the same address are unaffected.
    const other = await h.as("student");
    assert.equal((await h.client().post("/api/auth/login", { identifier: other.user.email, password: h.PASSWORD })).status, 200);
    assert.ok(await LoginAttempt.countDocuments());
});

test("operator injection and malformed bodies are rejected", async () => {
    await h.as("student");
    const injected = await h.client().post("/api/auth/login", { identifier: { $ne: null }, password: { $ne: null } });
    assert.equal(injected.status, 400);
    assert.equal((await h.client().post("/api/auth/login", "{not json")).status, 400);
    assert.equal((await h.client().get("/api/menu?canteen[$ne]=x")).status, 400);
});

test("password recovery resets the password and signs out every session", async () => {
    const student = await h.as("student");
    const c = h.client();
    const known = await c.post("/api/auth/forgot-password", { email: student.user.email });
    const unknown = await c.post("/api/auth/forgot-password", { email: "ghost@example.edu" });
    assert.deepEqual(known.body, unknown.body);
    const res = await c.post("/api/auth/reset-password", { email: student.user.email, code: codeFor(student.user.email), password: "Brand-new-pass-7" });
    assert.equal(res.status, 200);
    assert.equal((await student.get("/api/orders/my")).status, 401, "old session revoked");
    assert.equal((await c.post("/api/auth/login", { identifier: student.user.email, password: "Brand-new-pass-7" })).status, 200);
});

test("legacy bcrypt password still works and is upgraded; legacy email staff cannot sign in", async () => {
    const hash = await bcrypt.hash("oldpass", 10);
    await User.collection.insertOne({ name: "Old", email: "old@example.edu", password: hash, role: "student" });
    await User.collection.insertOne({ name: "Counter", email: "staff@legacy.example", password: await bcrypt.hash("staff123", 10), role: "staff" });
    assert.equal((await h.client().post("/api/auth/login", { identifier: "old@example.edu", password: "oldpass" })).status, 200);
    const upgraded = await User.findOne({ email: "old@example.edu" }).select("+password").lean();
    assert.match(upgraded.password, /^scrypt\$/);
    assert.equal((await h.client().post("/api/auth/login", { identifier: "staff@legacy.example", password: "staff123" })).status, 401);
});

test("admin provisions staff, who must change the temporary password first", async () => {
    const admin = await h.as("admin");
    const created = await admin.post("/api/admin/staff", { staffId: "sc-001", name: "Counter One", canteens: ["MAIN"] });
    assert.equal(created.status, 201);
    assert.equal(created.body.staff.staffId, "SC-001");
    assert.equal(created.body.staff.password, undefined);
    assert.equal((await admin.post("/api/admin/staff", { staffId: "SC-001", name: "Dup", canteens: ["MAIN"] })).status, 409);

    const staff = h.client();
    const login = await staff.post("/api/auth/login", { identifier: "sc-001", password: created.body.temporaryPassword });
    assert.equal(login.body.user.mustChangePassword, true);
    assert.equal((await staff.get("/api/staff/orders")).body.code, "PASSWORD_CHANGE_REQUIRED");
    const changed = await staff.post("/api/auth/change-password", { currentPassword: created.body.temporaryPassword, newPassword: "My-own-secret-42" });
    assert.equal(changed.status, 200);
    assert.equal((await staff.get("/api/staff/orders")).status, 200);
    assert.equal((await staff.get("/api/admin/staff")).status, 403, "staff cannot administer");
    assert.ok(await AuditLog.exists({ action: "staff.created" }));
});

test("deactivation, password reset and revocation end sessions immediately", async () => {
    const admin = await h.as("admin");
    let staff = await h.as("staff");
    const path = `/api/admin/staff/${staff.user._id}`;

    assert.equal((await admin.post(`${path}/revoke-sessions`)).body.revoked, 1);
    assert.equal((await staff.get("/api/staff/orders")).status, 401);

    await Session.deleteMany({ user: staff.user._id });
    const reset = await admin.post(`${path}/reset-password`);
    const c = h.client();
    assert.equal((await c.post("/api/auth/login", { identifier: staff.user.staffId, password: reset.body.temporaryPassword })).body.user.mustChangePassword, true);

    assert.equal((await admin.patch(path, { active: false })).status, 200);
    assert.equal((await c.get("/api/auth/me")).body.user, null);
    assert.equal((await h.client().post("/api/auth/login", { identifier: staff.user.staffId, password: reset.body.temporaryPassword })).status, 401);
});

test("every protected route rejects anonymous and wrong-role callers", async () => {
    const student = await h.as("student");
    const staff = await h.as("staff");
    const id = "a".repeat(24);
    const protectedRoutes = [
        ["GET", "/api/orders/my"], ["POST", "/api/orders"], ["GET", `/api/orders/${id}`],
        ["GET", "/api/staff/orders"], ["POST", `/api/staff/orders/${id}/decision`], ["PUT", "/api/staff/settings/ordering"],
        ["GET", "/api/menu/all"], ["POST", "/api/menu"], ["PATCH", `/api/menu/${id}/stock`],
        ["GET", "/api/admin/staff"], ["POST", "/api/admin/staff"], ["GET", "/api/admin/audit"],
        ["POST", `/api/pay/orders/${id}/start`], ["GET", `/api/pay/lookup/${id}`],
        ["POST", `/api/admin/staff/${id}/reset-password`], ["GET", "/api/admin/diagnostics"],
    ];
    for (const [method, path] of protectedRoutes) {
        const body = method === "GET" ? undefined : {};
        assert.equal((await h.client().request(method, path, body)).status, 401, `anonymous ${method} ${path}`);
        if (/staff|admin|menu/.test(path)) assert.equal((await student.request(method, path, body)).status, 403, `student ${method} ${path}`);
        else assert.equal((await staff.request(method, path, body)).status, 403, `staff ${method} ${path}`);
    }
});

test("state changes need the CSRF token and an allowed origin", async () => {
    const admin = await h.as("admin");
    const body = { staffId: "SC-9", name: "Nine", canteens: ["MAIN"] };
    const token = admin.state.csrf;
    admin.state.csrf = "";
    assert.equal((await admin.post("/api/admin/staff", body)).body.code, "CSRF");
    admin.state.csrf = token;
    assert.equal((await admin.post("/api/admin/staff", body, { Origin: "https://evil.example" })).body.code, "BAD_ORIGIN");
    assert.equal((await admin.post("/api/admin/staff", body, { Origin: "http://localhost:3000" })).status, 201);
});

test("logout invalidates the session server-side", async () => {
    const student = await h.as("student");
    const stolen = student.state.cookie;
    assert.equal((await student.post("/api/auth/logout")).status, 200);
    const replay = h.client();
    replay.state.cookie = stolen;
    assert.equal((await replay.get("/api/orders/my")).status, 401);
});

test("security headers, no-store on private data and no secrets in responses", async () => {
    const student = await h.as("student");
    const res = await student.get("/api/auth/me");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-powered-by"), null);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.ok(!JSON.stringify(res.body).includes("scrypt$"));
    assert.equal((await student.get("/api/orders/my")).headers.get("cache-control"), "no-store");
});

test("production configuration refuses unsafe settings", () => {
    const { execFileSync } = require("child_process");
    const out = execFileSync(process.execPath, ["-e", "console.log(JSON.stringify(require('./src/config/env').validate()))"], {
        cwd: `${__dirname}/..`,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: "production", PAYMENT_PROVIDER: "mock", APP_ORIGINS: "http://insecure.example" },
    }).toString();
    const problems = JSON.parse(out).join("\n");
    for (const expected of ["MONGO_URI", "APP_SECRET", "https", "mock is forbidden"]) assert.match(problems, new RegExp(expected));
});

test("admins can read the audit trail without secrets, reconcile and see diagnostics", async () => {
    const admin = await h.as("admin");
    const created = await admin.post("/api/admin/staff", { staffId: "AUDIT01", name: "Audited Staff", canteens: ["MAIN"] });
    assert.equal(created.status, 201);
    await admin.post(`/api/admin/staff/${created.body.staff.id}/reset-password`);

    const first = (await admin.get("/api/admin/audit?limit=1")).body;
    assert.equal(first.items[0].action, "staff.password_reset");
    const second = (await admin.get(`/api/admin/audit?limit=1&cursor=${first.nextCursor}`)).body;
    assert.equal(second.items[0].action, "staff.created");
    assert.ok(!JSON.stringify([first, second]).includes(created.body.temporaryPassword));

    const reconciled = await admin.post("/api/admin/reconcile");
    assert.equal(reconciled.status, 200);
    assert.deepEqual([reconciled.body.checked, reconciled.body.flagged], [0, []]);
    assert.ok((await admin.get("/api/admin/diagnostics")).body.ip);
});

test("staff change their own password, which signs out their other devices", async () => {
    const staff = await h.as("staff");
    const elsewhere = h.client();
    assert.equal((await elsewhere.post("/api/auth/login", { identifier: staff.user.staffId, password: h.PASSWORD })).status, 200);

    const wrong = await staff.post("/api/auth/change-password", { currentPassword: "not-my-password-1", newPassword: "Another-secret-77" });
    assert.equal(wrong.status, 400);
    const changed = await staff.post("/api/auth/change-password", { currentPassword: h.PASSWORD, newPassword: "Another-secret-77" });
    assert.equal(changed.status, 200);
    assert.equal((await staff.get("/api/staff/orders")).status, 200, "this device stays signed in");
    assert.equal((await elsewhere.get("/api/staff/orders")).status, 401);
    assert.equal((await h.client().post("/api/auth/login", { identifier: staff.user.staffId, password: h.PASSWORD })).status, 401);
    assert.equal((await h.client().post("/api/auth/login", { identifier: staff.user.staffId, password: "Another-secret-77" })).status, 200);
});

test("only an administrator can create or change staff accounts", async () => {
    const staff = await h.as("staff"); // every permission a staff member can hold
    const student = await h.as("student");
    const body = { staffId: "ROGUE01", name: "Rogue Staff", canteens: ["MAIN"] };
    for (const caller of [staff, student]) {
        assert.equal((await caller.post("/api/admin/staff", body)).status, 403);
        assert.equal((await caller.patch(`/api/admin/staff/${staff.user._id}`, { canteens: ["MAIN", "SCAS"] })).status, 403);
        assert.equal((await caller.post(`/api/admin/staff/${staff.user._id}/reset-password`)).status, 403);
    }
    assert.equal(await User.countDocuments({ staffId: "ROGUE01" }), 0);
    assert.equal((await (await h.as("admin")).post("/api/admin/staff", body)).status, 201);
});

test("logs never carry passwords, tokens, codes, addresses or database credentials", () => {
    const { redact } = require("../src/lib/logger");
    const text = JSON.stringify(redact({
        password: "p@ss", csrfToken: "t0k", cookie: "c00k", razorpaySignature: "s1g", code: "123456", email: "someone@example.edu",
        nested: [{ authorization: "Bearer abc" }], error: "failed to reach mongodb+srv://user:hunter2@cluster.example.net/db",
        status: 500, path: "/api/orders",
    }));
    for (const secret of ["p@ss", "t0k", "c00k", "s1g", "123456", "someone@", "Bearer abc", "hunter2"]) assert.ok(!text.includes(secret), secret);
    assert.ok(text.includes("/api/orders"), "harmless context is kept");
});

test("the server's default port matches the one the website expects", () => {
    const { execFileSync } = require("child_process");
    const port = execFileSync(process.execPath, ["-e", "console.log(require('./src/config/env').port)"], {
        cwd: `${__dirname}/..`, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    }).toString().trim();
    assert.equal(port, "5001");
    const site = require("fs").readFileSync(`${__dirname}/../../frontend/next.config.mjs`, "utf8");
    assert.ok(site.includes('"http://localhost:5001"'));
});

test("password guesses sent all at once cannot outrun the limit", async () => {
    const student = await h.as("student");
    const guess = () => h.client().post("/api/auth/login", { identifier: student.user.email, password: "nope-nope-1" });
    const results = await Promise.all(Array.from({ length: 40 }, guess));
    assert.equal(results.filter((r) => r.status === 401).length, 8, "passwords actually checked");
    assert.equal(results.filter((r) => r.status === 429).length, 32);
    // One address cannot use the burst to lock the account for every address.
    const counts = (await LoginAttempt.find().lean()).map((row) => row.count);
    assert.ok(Math.min(...counts) <= 8, `account-wide count ${counts}`);
    assert.equal((await guess()).status, 429);
});

test("several devices can sign in to one account at the same moment", async () => {
    const student = await h.as("student");
    const results = await Promise.all(Array.from({ length: 5 }, () => h.client().post("/api/auth/login", { identifier: student.user.email, password: h.PASSWORD })));
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
});

test("a signed-in session cannot be used to guess the current password", async () => {
    const staff = await h.as("staff");
    const change = (currentPassword) => staff.post("/api/auth/change-password", { currentPassword, newPassword: "Another-secret-77" });
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => change(`wrong-password-${i}`)));
    assert.equal(results.filter((r) => r.status === 400).length, 8, "passwords actually checked");
    assert.equal(results.filter((r) => r.status === 429).length, 22);
    assert.equal((await change(h.PASSWORD)).status, 429, "even the right one waits");
    assert.equal((await staff.get("/api/staff/orders")).status, 200, "the session itself is unaffected");
});

test("password requests beyond their share are refused before anything is counted or used up", async () => {
    const email = "rush@example.edu";
    assert.equal((await h.client().post("/api/auth/register/start", { email })).status, 202);
    const code = codeFor(email);
    const completion = { email, code, name: "Asha", password: h.PASSWORD };
    const w = await h.world();
    const share = config.limits.maxPasswordRequests;
    config.limits.maxPasswordRequests = 0; // as when the share is full
    try {
        for (const [who, path, body] of [
            [h.client(), "/api/auth/login", { identifier: email, password: h.PASSWORD }],
            [h.client(), "/api/auth/register/complete", completion],
            [h.client(), "/api/auth/reset-password", { email, code, password: h.PASSWORD }],
            [w.student, "/api/auth/change-password", { currentPassword: h.PASSWORD, newPassword: "Another-horse-12" }],
        ]) {
            const res = await who.post(path, body);
            assert.deepEqual([res.status, res.body.code], [503, "OVERLOADED"], path);
            assert.ok(Number(res.headers.get("retry-after")) >= 2, path);
        }
        assert.equal(await LoginAttempt.countDocuments(), 0, "no attempt was counted");
        await w.order(); // ordering has its own room and is not affected
    } finally {
        config.limits.maxPasswordRequests = share;
    }
    assert.equal((await h.client().post("/api/auth/register/complete", completion)).status, 201, "the code was not used up");
});

test("a rush of sign-ins gets only its share, and the share is given back", async () => {
    const student = await h.as("student");
    const signIn = () => h.client().post("/api/auth/login", { identifier: student.user.email, password: h.PASSWORD });
    const share = config.limits.maxPasswordRequests;
    config.limits.maxPasswordRequests = 3;
    try {
        const statuses = (await Promise.all(Array.from({ length: 7 }, signIn))).map((r) => r.status);
        assert.ok(statuses.includes(503), String(statuses));
        assert.ok(statuses.filter((s) => s === 200).length >= 3, String(statuses));
        assert.ok(statuses.every((s) => s === 200 || s === 503), String(statuses));
        for (let i = 0; i < 4; i++) assert.equal((await signIn()).status, 200);
    } finally {
        config.limits.maxPasswordRequests = share;
    }
});

test("hashing many passwords leaves the thread pool free for name lookups", async () => {
    let finished = 0;
    const hashes = Array.from({ length: 24 }, () => security.hashPassword(h.PASSWORD).then(() => { finished += 1; }));
    await new Promise((resolve, reject) => dns.lookup("localhost", (err) => (err ? reject(err) : resolve())));
    const finishedFirst = finished;
    await Promise.all(hashes);
    assert.ok(finishedFirst < 6, `the lookup waited for ${finishedFirst} of 24 hashes`);
});

test("checking old password hashes does not stall other requests", async () => {
    const stored = await bcrypt.hash(h.PASSWORD, 10); // the cost the old app used
    let last = Date.now();
    let longestStall = 0;
    const heartbeat = setInterval(() => {
        longestStall = Math.max(longestStall, Date.now() - last);
        last = Date.now();
    }, 5);
    try {
        const results = await Promise.all([
            ...Array.from({ length: 12 }, () => security.verifyPassword(h.PASSWORD, stored)),
            security.verifyPassword("Wrong-password-1", stored),
            security.verifyPassword(h.PASSWORD, "not a hash"),
        ]);
        longestStall = Math.max(longestStall, Date.now() - last);
        assert.deepEqual(results, [...Array(12).fill(true), false, false]);
    } finally {
        clearInterval(heartbeat);
    }
    assert.ok(longestStall < 250, `the server stopped responding for ${longestStall} ms`);
});

test("old password checks work when the server was started with preloaded code", () => {
    const preload = path.join(os.tmpdir(), `canteen-preload-${process.pid}.js`);
    fs.writeFileSync(preload, `if (!require("worker_threads").isMainThread) throw new Error("preloaded twice");`);
    try {
        const script = `
            const bcrypt = require("bcryptjs");
            const compare = require("./src/lib/legacyHash");
            compare("Correct-horse-9", bcrypt.hashSync("Correct-horse-9", 4)).then((ok) => process.exit(ok ? 0 : 2), () => process.exit(3));`;
        const run = spawnSync(process.execPath, ["--require", preload, "-e", script], { cwd: path.join(__dirname, ".."), timeout: 30000 });
        assert.equal(run.status, 0, String(run.stderr));
    } finally {
        fs.rmSync(preload, { force: true });
    }
});

/** Keeps the hashing places busy for a second or so, so that sign-ins have to queue. */
const busyHashing = (stored) => Promise.all(Array.from({ length: 18 }, () =>
    (stored ? security.verifyPassword(h.PASSWORD, stored) : security.hashPassword(h.PASSWORD))));

const attempts = async () => (await LoginAttempt.find().lean()).reduce((sum, row) => sum + row.count, 0);

/** Sends a sign-in and closes the connection while it is still being handled. */
async function giveUp(body) {
    const controller = new AbortController();
    const sent = fetch(`${h.url()}/api/auth/login`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: controller.signal,
    }).catch(() => {});
    await h.eventually(async () => (await attempts()) > 0);
    controller.abort();
    await sent;
}

for (const [kind, hash] of [["a current", null], ["an old", bcrypt.hashSync(h.PASSWORD, 10)]]) {
    test(`a sign-in given up while waiting is not checked and costs no attempt (${kind} password)`, async () => {
        const student = await h.as("student", hash ? { password: hash } : {});
        for (const password of [h.PASSWORD, "Wrong-password-1"]) {
            const sessions = await Session.countDocuments();
            const busy = busyHashing(hash);
            await giveUp({ identifier: student.user.email, password });
            await busy;
            await h.eventually(async () => (await attempts()) === 0);
            await new Promise((resolve) => setTimeout(resolve, 500));
            assert.equal(await Session.countDocuments(), sessions, "nobody was signed in");
            assert.equal(await attempts(), 0);
        }
    });
}

test("a password check that waits too long is refused as busy, not counted as a guess", async () => {
    const student = await h.as("student");
    const w = await h.world();
    const wait = config.limits.passwordWaitMs;
    config.limits.passwordWaitMs = -1; // any wait is already too long
    try {
        for (const [who, path, body] of [
            ...Array.from({ length: 10 }, () => [h.client(), "/api/auth/login", { identifier: student.user.email, password: "Wrong-password-1" }]),
            ...Array.from({ length: 10 }, () => [w.student, "/api/auth/change-password", { currentPassword: "Wrong-password-1", newPassword: "Another-horse-12" }]),
        ]) {
            const res = await who.post(path, body);
            assert.deepEqual([res.status, res.body.code], [503, "OVERLOADED"], path);
            assert.ok(Number(res.headers.get("retry-after")) >= 2, path);
        }
        assert.equal(await attempts(), 0, "nothing was guessed, so nothing is counted");
    } finally {
        config.limits.passwordWaitMs = wait;
    }
    assert.equal((await h.client().post("/api/auth/login", { identifier: student.user.email, password: h.PASSWORD })).status, 200);
});
