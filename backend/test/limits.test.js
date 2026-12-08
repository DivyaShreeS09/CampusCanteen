// The per-address and per-account request limits, switched on with small numbers.
// (Other test files lift them.) Limits are read at startup, so they are set before
// the app loads; their counters last the whole file, so the order of tests matters.
process.env.RATE_LIMIT_IP_PER_MINUTE = "60";
process.env.RATE_LIMIT_LOGIN_FAILURES_PER_IP = "5";
process.env.RATE_LIMIT_USER_WRITES_PER_MINUTE = "3";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers");
const config = require("../src/config/env");

before(h.start);
after(h.stop);

// First, while the address has no failures yet: the next test fails if these count.
test("sign-ins turned away as busy are not held against the address", async () => {
    const student = await h.as("student");
    const wait = config.limits.passwordWaitMs;
    config.limits.passwordWaitMs = -1;
    try {
        for (let i = 0; i < 8; i++) {
            const res = await h.client().post("/api/auth/login", { identifier: student.user.email, password: h.PASSWORD });
            assert.equal(res.status, 503);
        }
    } finally {
        config.limits.passwordWaitMs = wait;
    }
});

test("successful sign-ins from one address are not limited; failed ones are", async () => {
    const student = await h.as("student");
    const signIn = async (identifier, password) => (await h.client().post("/api/auth/login", { identifier, password })).status;

    // A campus behind one address: far more successes than the failure limit.
    for (let i = 0; i < 12; i++) assert.equal(await signIn(student.user.email, h.PASSWORD), 200);
    // A different account each time, so only the address limit can be what stops them.
    for (let i = 0; i < 5; i++) assert.equal(await signIn(`nobody${i}@example.edu`, "Wrong-password-1"), 401);
    assert.equal(await signIn("nobody9@example.edu", "Wrong-password-1"), 429);
});

test("one account's changes are limited without limiting others at the same address", async () => {
    const w = await h.world();
    const place = (student) => h.placeOrder(student, { items: [[w.food, 1]], slotId: w.pickup._id });

    for (let i = 0; i < 3; i++) assert.equal((await place(w.student)).status, 201);
    const refused = await place(w.student);
    assert.deepEqual([refused.status, refused.body.code], [429, "RATE_LIMITED"]);
    assert.equal((await place(await h.as("student"))).status, 201);
});

test("a flood from one address is refused, but payment webhooks still arrive", async () => {
    const statuses = [];
    for (let i = 0; i < 70; i++) statuses.push((await h.client().get("/api/slots?canteen=MAIN")).status);
    const first = statuses.indexOf(429);
    assert.ok(first > 0 && first <= 60, `first refusal at request ${first}`);
    assert.ok(statuses.slice(first).every((s) => s === 429));

    // Refused for its bad signature, not for the address being over its limit.
    const webhook = await h.client().post("/api/pay/webhook", { event: "payment.captured" }, { "X-Razorpay-Signature": "0".repeat(64) });
    assert.equal(webhook.status, 400);
    assert.equal((await h.client().get("/health")).status, 200);
});
