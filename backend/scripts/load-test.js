// Load test. It starts its own disposable database, mock payment gateway and
// real `src/server.js` processes, and has no option to point anywhere else, so it
// can never load a deployed system or move real money.
// Simulated students and staff behave like the web app: an event stream,
// conditional reads, fallback polling, retries and the whole payment-to-pickup flow.
//
//   npm run load-test                                  main plan (about 30 minutes)
//   npm run load-test -- --plan lunch                  one 60-minute lunch sitting, human pacing
//   npm run load-test -- --plan sustain --users 1000 --seconds 600
//   npm run load-test -- --plan capped --cores 0.1     one server held to part of a core (Windows)
//   npm run load-test -- --plan smoke                  a quick check of the script itself
//   ... --only active,restart                          some scenarios of a plan
//   ... --only steady --stages 50,250 --out load-results/small
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { monitorEventLoopDelay } = require("perf_hooks");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const User = require("../src/models/User");
const Session = require("../src/models/Session");
const Order = require("../src/models/Order");
const Slot = require("../src/models/Slot");
const Settings = require("../src/models/Settings");
const MenuItem = require("../src/models/MenuItem");
const { ACTIVE } = require("../src/services/orderState");
const { hashPassword, sha256, randomToken } = require("../src/lib/security");
const { minutesToLabel } = require("../src/lib/time");
const { startGateway } = require("./support/gateway");
const { startInstance, freePort } = require("./support/instance");
const { WINDOW_SECONDS, summarise, newestFirst, counters, record, phases, integrity, violations, staleScreens, verdict } = require("./support/measure");

const arg = (name, fallback) => {
    const at = process.argv.indexOf(`--${name}`);
    return at > -1 ? process.argv[at + 1] : fallback;
};
const PLAN = arg("plan", "main");
const ONLY = arg("only", "").split(",").filter(Boolean);
const CORES = Number(arg("cores", 0.1));
const OUT = path.resolve(__dirname, "..", arg("out", `load-results/${PLAN}`));
const STAGES = arg("stages", "50,100,250,500,1000,2000,3000,5000").split(",").map(Number);
const ACTIVE_STAGES = arg("active", "500,1000,2000,3000,5000").split(",").map(Number);
const PASSWORD = "Load-test-password-1";
const COUNTERS = 16; // staff screens, half per canteen
const PER_CANTEEN = COUNTERS / 2;
const SETTLE_MS = 8000;
const SIGN_IN_PATIENCE_MS = 90000; // how long someone keeps pressing "Sign in"
const STOCK = 1000000; // tracked, but never running out
const SERVER_ENV = {
    // Every simulated user shares one address, so the per-address limits are lifted.
    RATE_LIMIT_IP_PER_MINUTE: "100000000",
    RATE_LIMIT_LOGIN_FAILURES_PER_IP: "100000000",
    // One-minute payment window, so unpaid orders can expire during a run.
    PAYMENT_WINDOW_MINUTES: "1",
};

const typical = { orderChance: 0.5, repeat: false }; // half browse, half order once
// How long people take in the lunch plan, in seconds [low, high].
const HUMAN = {
    browse: [15, 90],
    accept: [5, 40], // PENDING until a counter accepts
    start: [5, 45], // paid until cooking starts
    cook: [120, 420],
    collect: [30, 180], // ready until the student is at the counter
};
// Share of the sitting's students arriving in each part of the hour.
// An assumption about a lunch rush, not measured campus data.
const ARRIVALS = [
    { from: 0, to: 10 / 60, share: 0.35 },
    { from: 10 / 60, to: 25 / 60, share: 0.35 },
    { from: 25 / 60, to: 45 / 60, share: 0.3 },
];
const arrivalSeconds = (seconds) => {
    let left = Math.random();
    const part = ARRIVALS.find((p) => (left -= p.share) < 0) || ARRIVALS[ARRIVALS.length - 1];
    return between(part.from, part.to) * seconds;
};
const active = { orderChance: 1, repeat: true }; // everybody orders, again and again
const steps = (name, list, options) => list.map((users) => ({ name, users, ...options }));
const PLANS = {
    main: () => [
        ...steps("steady", STAGES, { ...typical, seconds: 60 }),
        ...steps("active", ACTIVE_STAGES, { ...active, seconds: 90 }),
        ...steps("spike", [1000, 3000], { ...typical, seconds: 60, ramp: 2 }),
        ...steps("two-instances", [2000, 3000], { ...active, seconds: 90, instances: 2 }),
        { name: "restart", users: 1000, seconds: 120, ...active, killAt: 0.35, downMs: 8000 },
        { name: "restart-one-of-two", users: 1000, seconds: 120, ...active, instances: 2, killAt: 0.35, downMs: 15000 },
        { name: "reconnect-storm", users: 3000, seconds: 90, ...active, dropStreamsAt: 0.5 },
        { name: "polling-only", users: 1000, seconds: 90, ...active, maxStreams: 0 },
        // Every item has counted stock, so every order is a transaction on shared documents.
        { name: "tracked-stock", users: 1000, seconds: 90, ...active, trackStock: true },
    ],
    lunch: () => [{ name: "lunch", users: Number(arg("users", 4000)), seconds: Number(arg("seconds", 3600)), orderChance: 0.9, repeat: false, human: true, keepMemory: true, paymentWindowMinutes: 15, trackStock: true }],
    sustain: () => [{ name: "sustained", users: Number(arg("users", 1000)), seconds: Number(arg("seconds", 600)), ...active, instances: Number(arg("instances", 1)), keepMemory: true }],
    capped: () => [
        ...steps("capped-typical", [50, 100, 200, 400], { ...typical, seconds: 90, cores: CORES }),
        ...steps("capped-active", [25, 50, 100, 200], { ...active, seconds: 90, cores: CORES }),
    ],
    // Many students sign in at the same moment while others are ordering and paying.
    // The control run is the same ordering traffic without the rush. "legacy" accounts
    // still carry the old bcrypt hash, as every existing account will on the first day.
    "login-rush": () => {
        const run = (name, extra) => ({ name, users: 200, seconds: 150, ...active, ...extra });
        const rush = (users, extra) => ({ rush: { users, at: 0.2, spreadMs: 2000, ...extra } });
        return [
            run("login-control"),
            run("login-rush", rush(1000)),
            run("login-rush-large", rush(3000)),
            run("login-rush-legacy", rush(1000, { legacy: true })),
            run("login-capped-control", { users: 25, cores: CORES }),
            run("login-capped-rush", { users: 25, cores: CORES, ...rush(100) }),
            run("login-capped-legacy", { users: 25, cores: CORES, ...rush(100, { legacy: true }) }),
        ];
    },
    smoke: () => [
        { name: "active", users: 40, seconds: 30, ...active, trackStock: true },
        { name: "two-instances", users: 40, seconds: 30, ...active, instances: 2 },
        { name: "restart", users: 60, seconds: 45, ...active, killAt: 0.3, downMs: 5000 },
        { name: "polling-only", users: 20, seconds: 30, ...active, maxStreams: 0 },
        { name: "reconnect-storm", users: 40, seconds: 30, ...active, dropStreamsAt: 0.5 },
    ],
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const between = (low, high) => low + Math.random() * (high - low);
const chance = (p) => Math.random() < p;
const pick = (items) => items[Math.floor(Math.random() * items.length)];
let run; // everything about the scenario in progress
let servers = []; // [{ instance, probe, up }]
let gateway;

const freshRun = (options) => ({
    ...options,
    ...counters(),
    deadline: 0,
    closed: false,
    requested: new Map(), // idempotency key -> what the student asked for
    owners: new Map(), // order id -> { student, canteen }, to try other people's
    intrusions: { attempts: 0, allowed: 0 },
    stream: { opened: 0, refused: 0, dropped: 0 },
    toStudent: [],
    toStaff: [],
    changedAt: new Map(), // "order:status" -> when staff asked for it
    pins: new Map(), // what each student would show at the counter
    attempted: new Map(), // idempotency key -> student
    placed: new Map(), // order id -> when the student got the answer
    gaveUp: { orders: 0, payments: 0 },
    mismatchedReplays: 0,
    accepted: new Set(),
    paid: new Set(),
    refunded: new Set(),
    captured: new Map(), // order id -> gateway payment that took the money
    capturedAt: new Map(),
    payer: new Map(), // order id -> who paid, and which confirmations their journey sends
    paying: new Set(), // payments a student is still in the middle of
    undelivered: [], // webhooks the gateway will have to send again
    webhooks: new Set(),
    seenByStudent: new Map(), // "order:student"
    leaks: { canteen: 0 },
    unsorted: 0,
    races: { decisions: 0, bothWon: 0 },
    views: new Map(), // order id -> status its student's screen last showed
    screens: new Map(), // order id -> when that screen last read, and when it stopped
    startedAt: 0,
    cancelled: new Set(),
    streams: new Set(),
    samples: [], // every request with its start time, kept only for rush scenarios
    signIns: { times: [], gaveUp: 0, from: 0, until: 0 },
});

const open = () => Date.now() < run.deadline;
/** Think time that never runs past the end of the scenario. */
const pause = (ms) => sleep(Math.max(0, Math.min(ms, run.deadline - Date.now())));

/** As a load balancer: any server that is up. */
const server = () => pick(servers.filter((s) => s.up).length ? servers.filter((s) => s.up) : servers).instance.url;

/** One timed request, counted if it started inside the measured window. */
async function call(name, who, method, url, body, headers = {}) {
    const current = run;
    const started = performance.now();
    const counted = Date.now() < current.deadline;
    let status = 0;
    let data = null;
    let etag = null;
    try {
        const res = await fetch(server() + url, {
            method,
            // The website waits 20 s. Other traffic keeps the stricter 10 s it was always measured with.
            signal: AbortSignal.timeout(name === "rush-login" ? 20000 : 10000),
            headers: {
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                ...(who.cookie ? { Cookie: who.cookie } : {}),
                ...(method !== "GET" && who.csrf ? { "X-CSRF-Token": who.csrf } : {}),
                ...headers,
            },
            body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        });
        status = res.status;
        etag = res.headers.get("etag");
        data = status === 304 ? null : await res.json().catch(() => null);
        const cookie = res.headers.get("set-cookie");
        if (cookie) who.cookie = cookie.split(";")[0];
        if (data?.csrfToken) who.csrf = data.csrfToken;
    } catch (err) {
        data = { code: err.name === "TimeoutError" ? "TIMEOUT" : "NETWORK" };
    }
    if (counted) {
        const ms = performance.now() - started;
        record(current, { name, method, headers, status, code: data?.code, ms, sinceStartMs: Date.now() - current.startedAt });
        if (current.rush) current.samples.push({ name, at: Date.now() - ms, ms, status, code: data?.code });
    }
    return { status, data, etag, ok: status >= 200 && status < 300, unreachable: status === 0 || data?.code === "OVERLOADED" || data?.code === "PAYMENT_IN_PROGRESS" };
}

/** The same request again, as the app (or an impatient person) would after no answer. */
async function persist(attempts, send) {
    let result = await send();
    for (let i = 1; i < attempts && result.unreachable; i++) {
        await sleep(between(1000, 3000) * i);
        result = await send();
    }
    return result;
}

/** An event stream with the web app's reconnect behaviour. */
function listen(who, onChange) {
    const current = run;
    const handle = { connected: false, stopped: false, controller: null };
    handle.close = () => {
        handle.stopped = true;
        handle.controller?.abort();
        current.streams.delete(handle);
    };
    current.streams.add(handle);
    (async () => {
        let failures = 0;
        while (!handle.stopped) {
            handle.controller = new AbortController();
            try {
                const res = await fetch(`${server()}/api/events`, { headers: { Cookie: who.cookie }, signal: handle.controller.signal });
                if (res.status !== 200) {
                    current.stream.refused += 1;
                    await res.arrayBuffer();
                } else {
                    current.stream.opened += 1;
                    handle.connected = true;
                    failures = 0;
                    const decoder = new TextDecoder();
                    for await (const chunk of res.body) {
                        const text = decoder.decode(chunk, { stream: true });
                        if (text.includes("event: changed")) onChange(true);
                        else if (text.includes("event: ready")) onChange(false);
                    }
                }
            } catch {
                if (!handle.stopped) current.stream.dropped += 1;
            }
            handle.connected = false;
            if (!handle.stopped) await sleep(Math.min(2000 * 2 ** failures++, 60000) * between(0.5, 1.5));
        }
    })();
    return handle;
}

/** Refresh on every pushed change and on a fallback timer, never overlapping; retry failures soon. */
function watcher(who, fallbackMs, refresh, onNotice = () => {}) {
    let wake = () => {};
    let dirty = true;
    let fresh = false;
    let failures = 0;
    let due = 0;
    const stream = listen(who, (pushed) => {
        if (pushed) onNotice();
        dirty = true;
        fresh = fresh || pushed;
        wake();
    });
    return {
        stream,
        /** Waits at most `tickMs` for a reason to refresh, and refreshes if there is one. */
        async next(tickMs = 1000) {
            if (!dirty && Date.now() < due) {
                await new Promise((resolve) => {
                    const timer = setTimeout(resolve, tickMs);
                    wake = () => { clearTimeout(timer); resolve(); };
                });
            }
            if (!dirty && Date.now() < due) return;
            const pushed = fresh;
            dirty = false;
            fresh = false;
            const ok = await refresh(pushed);
            const interval = stream.connected ? 60000 : fallbackMs;
            failures = ok ? 0 : failures + 1;
            if (!ok) fresh = fresh || pushed;
            const wait = failures ? Math.min(Math.min(interval, 5000) * 2 ** (failures - 1), 60000) : interval;
            due = Date.now() + wait * between(0.8, 1.2);
        },
    };
}

/** What the gateway does independently of the student's phone. It keeps retrying. */
function deliver(payment) {
    const current = run;
    const { body, headers } = gateway.webhook(payment);
    const send = () => persist(5, () => call("webhook", {}, "POST", "/api/pay/webhook", body, headers));
    const done = Promise.all([send(), send()]) // gateways redeliver
        .then((results) => { if (!results.some((r) => r.ok)) current.undelivered.push({ body, headers }); })
        .finally(() => current.webhooks.delete(done));
    current.webhooks.add(done);
    return done;
}

async function pay(who, id) {
    const current = run;
    await persist(3, () => call("payment-lookup", who, "GET", `/api/pay/lookup/${id}`));
    const started = await persist(5, () => call("payment-start", who, "POST", `/api/pay/orders/${id}/start`));
    if (!started.ok) return void (current.gaveUp.payments += 1);
    const gatewayOrder = started.data.razorpayOrderId;
    if (chance(0.1)) await deliver(gateway.pay(gatewayOrder, { status: "failed" }).payment);
    await sleep(between(500, 2000)); // in the checkout window
    const { payment, signature } = gateway.pay(gatewayOrder);
    current.captured.set(id, payment.id);
    current.capturedAt.set(id, Date.now());

    const luck = Math.random();
    current.payer.set(id, { who, route: luck < 0.01 ? "tab closed, no webhook is ever sent" : luck < 0.04 ? "webhook only" : "webhook and browser" });
    if (luck < 0.01) {
        // Tab closed and the webhook never arrives: reopening the page asks the gateway.
        await sleep(between(2000, 5000));
        const checked = await persist(5, () => call("payment-check", who, "POST", `/api/pay/orders/${id}/check`));
        if (checked.data?.order?.paymentStatus === "PAID") current.paid.add(id);
        return;
    }
    const webhooks = deliver(payment);
    if (luck < 0.04) return void (await webhooks); // the browser never reports back
    const verify = () => persist(5, () => call("payment-verify", who, "POST", `/api/pay/orders/${id}/verify`, { razorpayPaymentId: payment.id, razorpaySignature: signature }));
    const results = await Promise.all(chance(0.1) ? [verify(), verify()] : [verify()]);
    await webhooks;
    if (results.some((r) => r.data?.order?.paymentStatus === "PAID")) current.paid.add(id);
    else if (!results.some((r) => r.ok)) current.gaveUp.payments += 1;
}

/** The "My Orders" page for one order, until it is finished. */
async function track(account, who, id) {
    const current = run;
    let etag = null;
    let done = false;
    let paying = false;
    let completing = false;
    let walkedAway = false;
    let shown = null;
    const screen = { readAt: 0, stoppedAt: 0, connected: false };
    current.screens.set(id, screen);
    const watch = watcher(who, 7000, async (fresh) => {
        screen.askedAt = Date.now();
        const res = await call("track", who, "GET", "/api/orders/my?scope=active&limit=50", undefined,
            fresh ? { "X-Refresh": "1" } : etag ? { "If-None-Match": etag } : {});
        screen.askedAt = 0;
        if (res.status === 304 || res.status === 200) [screen.readAt, screen.refused] = [Date.now(), 0];
        else screen.refused = (screen.refused || 0) + 1; // why a screen fell behind
        if (res.status === 304) return true;
        if (res.status !== 200) return false;
        etag = res.etag;
        for (const o of res.data.orders) current.seenByStudent.set(`${o._id}:${account.id}`, true);
        if (!newestFirst(res.data.orders)) current.unsorted += 1;
        const order = res.data.orders.find((o) => o._id === id);
        const status = order?.status || "FINISHED";
        if (status !== shown) {
            const since = current.changedAt.get(`${id}:${status}`);
            if (since) current.toStudent.push(performance.now() - since);
            shown = status;
        }
        current.views.set(id, status);
        if (!order) done = true;
        if (order?.pickupCode) current.pins.set(id, order.pickupCode);
        return true;
    }, () => { screen.noticeAt = Date.now(); });
    while (!done && !current.closed && Date.now() < current.deadline + SETTLE_MS) {
        await watch.next();
        if (!open()) continue; // keep the screen current, start nothing new
        if (shown === "ACCEPTED" && !paying) {
            paying = true;
            if (chance(0.03)) { walkedAway = done = true; continue; } // never pays: the order expires
            if (current.human && chance(0.02)) { // changes their mind instead
                const res = await persist(3, () => call("student-cancel", who, "POST", `/api/orders/${id}/cancel`));
                if (res.ok) current.cancelled.add(id);
                continue;
            }
            await pause(current.human ? between(5000, 60000) : between(1000, 3000));
            if (open()) {
                // Not awaited: the website goes on refreshing while a payment is under way.
                const payment = pay(who, id);
                current.paying.add(payment);
                screen.paying = true;
                payment.finally(() => {
                    current.paying.delete(payment);
                    screen.paying = false;
                });
            }
        } else if (shown === "PICKUP_VERIFIED" && !completing) {
            completing = true;
            await persist(3, () => call("complete", who, "POST", `/api/orders/${id}/complete`));
        }
    }
    if (walkedAway) current.views.delete(id); // no screen left to keep current
    screen.stoppedAt = Date.now();
    screen.connected = watch.stream.connected;
    watch.stream.close();
}

async function history(account, who) {
    const first = await call("history", who, "GET", "/api/orders/my?scope=history&limit=5");
    if (!first.ok) return;
    const rows = [...first.data.orders];
    if (first.data.nextCursor) {
        const second = await call("history", who, "GET", `/api/orders/my?scope=history&limit=5&cursor=${encodeURIComponent(first.data.nextCursor)}`);
        if (second.ok) rows.push(...second.data.orders);
    }
    if (!newestFirst(rows) || new Set(rows.map((o) => o._id)).size !== rows.length) run.unsorted += 1;
    for (const o of rows) run.seenByStudent.set(`${o._id}:${account.id}`, true);
}

async function placeOrder(account, who, canteen, menu, slots) {
    const body = { canteen, slotId: slots[slots.length - 1]._id, items: [{ menuItemId: pick(menu)._id, quantity: 1 + Math.floor(Math.random() * 3) }] };
    const key = crypto.randomUUID();
    const submit = () => persist(6, () => call("place-order", who, "POST", "/api/orders", body, { "Idempotency-Key": key }));
    run.attempted.set(key, account.id);
    run.requested.set(key, body);
    // One in ten taps twice.
    const results = (await Promise.all(chance(0.1) ? [submit(), submit()] : [submit()])).filter((r) => r.ok);
    if (!results.length) {
        run.gaveUp.orders += 1;
        return null;
    }
    if (new Set(results.map((r) => r.data._id)).size > 1) run.mismatchedReplays += 1;
    const id = results[0].data._id;
    run.placed.set(id, performance.now());
    run.owners.set(id, { student: account.id, canteen });
    return id;
}

/** Someone trying order ids that are not theirs. Every one must be refused. */
async function intrude(who, mayUse, requests) {
    const others = [];
    for (const [id, owner] of run.owners) {
        if (mayUse(owner)) others.push(id);
        if (others.length >= 20) break;
    }
    if (!others.length) return;
    const id = pick(others);
    // Bodies are valid, so a refusal can only come from the access check.
    for (const [method, url, body = {}] of requests(id)) {
        const res = await call("intrusion", who, method, url, method === "GET" ? undefined : body);
        run.intrusions.attempts += 1;
        if (res.ok) run.intrusions.allowed += 1;
    }
}

/** A student: arrives, browses, maybe orders, then tracks, pays and collects. */
async function student(account) {
    await sleep(run.human ? arrivalSeconds(run.seconds) * 1000 : Math.random() * run.ramp * 1000);
    const who = { ...account.session };
    if (account.signsIn) {
        who.cookie = "";
        const login = await persist(3, () => call("login", who, "POST", "/api/auth/login", { identifier: account.email, password: PASSWORD }));
        if (!login.ok) return;
    }
    const canteen = pick(["MAIN", "MAIN", "SCAS"]);
    do {
        if (!open()) return;
        await persist(3, () => call("session", who, "GET", "/api/auth/me"));
        const [menu, , slots] = await Promise.all([
            persist(3, () => call("menu", who, "GET", `/api/menu?canteen=${canteen}`)),
            persist(3, () => call("ordering-status", who, "GET", "/api/settings/ordering-status")),
            persist(3, () => call("slots", who, "GET", `/api/slots?canteen=${canteen}`)),
        ]);
        // No slot left (a run crossing midnight): wait, as a student would.
        if (!menu.ok || !slots.ok || !slots.data.length) {
            await pause(between(3000, 8000));
            continue;
        }
        await pause(run.human ? between(...HUMAN.browse) * 1000 : between(2000, 6000));
        if (!open()) return;

        if (chance(run.orderChance)) {
            const id = await placeOrder(account, who, canteen, menu.data, slots.data);
            if (id) await track(account, who, id);
            if (open() && chance(0.05)) {
                await intrude(who, (owner) => owner.student !== account.id, (other) => [
                    ["GET", `/api/orders/${other}`],
                    ["GET", `/api/orders/${other}/receipt`],
                    ["POST", `/api/pay/orders/${other}/start`],
                    ["GET", `/api/staff/orders/${other}`],
                ]);
            }
            if (open() && chance(0.2)) await history(account, who);
        } else if (!run.human) {
            do { // keeps the menu on screen, revalidating it
                await pause(between(20000, 40000));
                if (open()) await call("menu-refresh", who, "GET", `/api/menu?canteen=${canteen}`, undefined, menu.etag ? { "If-None-Match": menu.etag } : {});
            } while (open() && !run.repeat);
        }
        if (run.repeat) await pause(between(5000, 15000));
    } while (run.repeat && open());
}

/** One of many signing in at once, who keeps trying for a while, then loads the first page. */
async function rushSignIn(account) {
    const current = run;
    await sleep(Math.random() * current.rush.spreadMs);
    const who = { cookie: "", csrf: "" };
    const started = Date.now();
    let login;
    for (;;) {
        login = await call("rush-login", who, "POST", "/api/auth/login", { identifier: account.email, password: PASSWORD });
        // A person presses the button again after no answer or any "try later" answer.
        if (login.ok || (!login.unreachable && login.status < 500) || Date.now() - started > SIGN_IN_PATIENCE_MS) break;
        await sleep(between(2000, 6000));
    }
    if (!login.ok) {
        current.signIns.gaveUp += 1;
        return;
    }
    current.signIns.times.push(Date.now() - started);
    await call("rush-first-page", who, "GET", "/api/auth/me");
}

/** A counter screen: hears about changes as they are pushed and works its share, several at once. */
async function counter(index, staff) {
    const current = run;
    const { session, canteen } = staff[index];
    const share = index >> 1;
    const colleague = staff[(index + 2) % COUNTERS].session; // same canteen
    const orders = new Map();
    const busy = new Set();
    let since = null;
    let etag = null;
    const mine = (order) => parseInt(order._id.slice(-4), 16) % PER_CANTEEN === share;
    const dueAt = new Map(); // "order:status" -> when a person would get to it
    const wait = { PENDING: HUMAN.accept, PAYMENT_VERIFIED: HUMAN.start, PREPARING: HUMAN.cook, READY: HUMAN.collect };
    const due = (order) => {
        if (!current.human) return true;
        const key = `${order._id}:${order.status}`;
        if (!dueAt.has(key)) dueAt.set(key, Date.now() + between(...wait[order.status]) * 1000);
        return Date.now() >= dueAt.get(key);
    };
    const note = (order) => {
        if (order.canteen !== canteen) current.leaks.canteen += 1;
        const known = orders.get(order._id);
        if (!known && order.status === "PENDING" && mine(order)) {
            const placedAt = current.placed.get(order._id);
            if (placedAt) current.toStaff.push(performance.now() - placedAt);
        }
        if (!ACTIVE.includes(order.status)) orders.delete(order._id); // nothing left to do
        else if (!known || !(known.updatedAt > order.updatedAt)) {
            orders.set(order._id, order);
            if (wait[order.status] && mine(order)) due(order); // the clock starts when it is seen
        }
    };
    const watch = watcher(session, 5000, async (fresh) => {
        let cursor = "";
        const first = since === null;
        let changed = first;
        for (let pages = 0; pages < 200; pages++) {
            const url = first ? `/api/staff/orders?limit=100${cursor}` : `/api/staff/orders/changes?since=${encodeURIComponent(since)}${cursor}`;
            const res = await call(first ? "staff-list" : "staff-changes", session, "GET", url, undefined,
                first || cursor ? {} : fresh ? { "X-Refresh": "1" } : etag ? { "If-None-Match": etag } : {});
            if (res.status === 304) return true;
            if (res.status !== 200) return false;
            if (!first && !cursor) etag = res.etag;
            if (first && !newestFirst(res.data.orders)) current.unsorted += 1;
            changed = changed || res.data.orders.length > 0;
            res.data.orders.forEach(note);
            if (!res.data.nextCursor) {
                since = res.data.serverTime;
                break;
            }
            cursor = `&cursor=${encodeURIComponent(res.data.nextCursor)}`;
        }
        if (changed) await call("staff-summary", session, "GET", "/api/staff/orders/summary", undefined, fresh ? { "X-Refresh": "1" } : {});
        return true;
    });

    const send = (who, order, name, method, url, body) => persist(3, () => call(name, who, method, `/api/staff/orders/${order._id}${url}`, body));
    const act = async (order, name, method, url, body, to) => {
        current.changedAt.set(`${order._id}:${to}`, performance.now());
        const res = await send(session, order, name, method, url, body);
        if (res.ok) orders.set(order._id, res.data);
        else if (res.status === 409) orders.delete(order._id); // it moved on; wait to hear
        return res.ok;
    };

    async function handle(order) {
        if (order.status === "PENDING") {
            current.changedAt.set(`${order._id}:ACCEPTED`, performance.now());
            const accept = (who) => send(who, order, "staff-accept", "POST", "/decision", { decision: "ACCEPT" });
            const raced = chance(0.05); // a colleague taps the same order at the same moment
            const results = await Promise.all(raced ? [accept(session), accept(colleague)] : [accept(session)]);
            const won = results.filter((r) => r.ok);
            if (raced) {
                current.races.decisions += 1;
                if (won.length > 1) current.races.bothWon += 1;
            }
            if (won.length) {
                current.accepted.add(order._id);
                orders.set(order._id, won[0].data);
            } else if (results[0].status === 409) orders.delete(order._id);
        } else if (order.status === "PAYMENT_VERIFIED") {
            if (chance(0.02)) {
                if (await act(order, "staff-cancel", "POST", "/cancel", { reason: "Item ran out" }, "REFUND_PENDING")) {
                    if (await act(order, "staff-refund", "POST", "/refund", {}, "FINISHED")) current.refunded.add(order._id);
                }
            } else await act(order, "staff-status", "PUT", "/status", { status: "PREPARING" }, "PREPARING");
        } else if (order.status === "PREPARING") {
            await act(order, "staff-status", "PUT", "/status", { status: "READY" }, "READY");
        } else if (order.status === "READY") {
            await act(order, "staff-handover", "POST", "/verify-pickup", { code: current.pins.get(order._id) }, "PICKUP_VERIFIED");
        }
    }

    const actionable = (order) => mine(order) && !busy.has(order._id)
        && (["PENDING", "PAYMENT_VERIFIED", "PREPARING"].includes(order.status) || (order.status === "READY" && current.pins.has(order._id)))
        && due(order);

    let probed = Date.now();
    while (open() && !current.closed) {
        await watch.next(250);
        if (Date.now() - probed > 10000) {
            probed = Date.now();
            // This counter belongs to one canteen; the other's orders must not exist for it.
            await intrude(session, (owner) => owner.canteen !== canteen, (other) => [
                ["GET", `/api/staff/orders/${other}`],
                ["POST", `/api/staff/orders/${other}/cancel`, { reason: "Intrusion check" }],
                ["GET", `/api/admin/staff`],
            ]);
        }
        for (const order of orders.values()) {
            if (busy.size >= 6 || !open()) break;
            if (!actionable(order)) continue;
            busy.add(order._id);
            handle(order).finally(() => busy.delete(order._id));
        }
    }
    watch.stream.close();
}

const probe = async (s, url = "/stats") => (await fetch(s.probe + url, { signal: AbortSignal.timeout(20000) })).json();
const serverStatus = () => mongoose.connection.db.admin().command({ serverStatus: 1 });

/** CPU seconds used so far by the database process. */
function databaseCpuSeconds(pid) {
    try {
        if (process.platform === "win32") {
            return Number(execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).CPU`]).toString().trim());
        }
        const fields = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
        return (Number(fields[11]) + Number(fields[12])) / 100;
    } catch {
        return null;
    }
}

function capCpu(pid, cores) {
    if (process.platform !== "win32") throw new Error("--plan capped needs Windows (job objects). On Linux, run the server under a cgroup CPU quota.");
    execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "support", "cpu-cap.ps1"), "-ProcessId", String(pid), "-Cores", String(cores)]);
}

async function launch({ env, ...options }) {
    const probePort = await freePort();
    const instance = await startInstance({ ...options, env: { ...SERVER_ENV, ...env, PROBE_PORT: String(probePort) }, preload: [path.join(__dirname, "support", "probe.js")] });
    return { instance, probe: `http://127.0.0.1:${probePort}`, up: true };
}

/** Fresh server processes for every scenario, so one cannot colour the next. */
async function restartServers(options, count, cores) {
    await Promise.all(servers.map((s) => s.instance.kill()));
    servers = await Promise.all(Array.from({ length: count }, () => launch(options)));
    if (cores) for (const s of servers) capCpu(s.instance.pid(), cores);
}

async function scenario(options, people, connection) {
    await Promise.all([Order.deleteMany({}), mongoose.connection.db.collection("webhookevents").deleteMany({})]);
    const counted = options.trackStock ? STOCK : null;
    await MenuItem.updateMany({}, { $set: { "stock.MAIN": counted, "stock.SCAS": counted } });
    const env = options.paymentWindowMinutes ? { PAYMENT_WINDOW_MINUTES: String(options.paymentWindowMinutes) } : {};
    await Promise.all(servers.map((s) => s.instance.kill()));
    servers = [];
    await sleep(1000);
    const ownConnections = (await serverStatus()).connections.current; // the load test's own
    await restartServers({ ...connection, env }, options.instances || 1, options.cores);
    await sleep(1500);
    if (options.rush) {
        const ids = people.students.slice(options.users, options.users + options.rush.users).map((s) => s.id);
        const password = options.rush.legacy ? await bcrypt.hash(PASSWORD, 10) : await hashPassword(PASSWORD);
        await User.updateMany({ _id: { $in: ids } }, { $set: { password } });
    }
    run = freshRun({ ramp: 15, ...options });
    const current = run;
    if (options.maxStreams !== undefined) for (const s of servers) await probe(s, `/max-streams?n=${options.maxStreams}`);

    const lag = monitorEventLoopDelay({ resolution: 10 });
    lag.enable();
    const dbBefore = await serverStatus();
    const dbPid = Number(dbBefore.pid);
    const dbCpuBefore = databaseCpuSeconds(dbPid);
    const generatorBefore = process.cpuUsage();
    const usage = new Map(); // pid -> { first, last } CPU microseconds
    let peakRss = 0;
    let peakStreams = 0;
    let peakSockets = 0;
    let peakDbConnections = 0;
    let loopDelay = 0;
    let poolWait = 0;
    const memory = [];
    const startedAt = Date.now();
    const sample = async () => {
        const [all, db] = await Promise.all([
            Promise.all(servers.map((s) => (s.up ? probe(s).catch(() => null) : null))),
            serverStatus().catch(() => null),
        ]);
        if (db) peakDbConnections = Math.max(peakDbConnections, db.connections.current - ownConnections);
        const alive = all.filter(Boolean);
        for (const stats of alive) {
            const used = stats.cpu.user + stats.cpu.system;
            usage.set(stats.pid, { first: usage.get(stats.pid)?.first ?? used, last: used });
            loopDelay = Math.max(loopDelay, stats.eventLoopDelayP99Ms);
            poolWait = Math.max(poolWait, stats.threadPoolWaitMaxMs);
        }
        if (!alive.length) return;
        const rss = alive.reduce((sum, s) => sum + s.memory.rss, 0);
        const streams = alive.reduce((sum, s) => sum + s.streams, 0);
        peakRss = Math.max(peakRss, rss);
        peakStreams = Math.max(peakStreams, streams);
        const sockets = alive.reduce((sum, s) => sum + s.sockets, 0);
        peakSockets = Math.max(peakSockets, sockets);
        memory.push({ t: Math.round((Date.now() - startedAt) / 1000), rssMb: Math.round(rss / 1048576), streams, sockets });
    };
    for (const s of servers) await probe(s, "/stats?reset=1");
    await sample();
    const sampler = setInterval(sample, 2000);
    current.startedAt = Date.now();
    current.deadline = current.startedAt + options.seconds * 1000;

    const events = [];
    if (options.killAt) {
        events.push(sleep(options.seconds * 1000 * options.killAt).then(async () => {
            const victim = servers[0];
            const killedAt = Date.now();
            await sample();
            await victim.instance.kill();
            // A load balancer takes a couple of seconds to notice.
            setTimeout(() => { if (servers.length > 1) victim.up = false; }, 2000);
            await sleep(options.downMs);
            const startup = await victim.instance.start();
            victim.up = true;
            current.restart = { downForMs: Date.now() - killedAt, ...startup };
        }));
    }
    if (options.dropStreamsAt) {
        events.push(sleep(options.seconds * 1000 * options.dropStreamsAt).then(async () => {
            const before = (await probe(servers[0])).streams;
            await probe(servers[0], "/drop-streams");
            const at = Date.now();
            let now = 0;
            while (Date.now() - at < 30000 && (now = (await probe(servers[0]).catch(() => ({ streams: 0 }))).streams) < before * 0.9) await sleep(250);
            current.storm = { dropped: before, backTo: now, secondsToRecover: Math.round((Date.now() - at) / 100) / 10 };
        }));
    }

    if (options.rush) {
        events.push(sleep(options.seconds * 1000 * options.rush.at).then(async () => {
            current.signIns.from = Date.now();
            await Promise.all(people.students.slice(options.users, options.users + options.rush.users).map(rushSignIn));
            current.signIns.until = Date.now();
        }));
    }

    const staff = people.staff;
    const everyone = Promise.all([
        ...people.students.slice(0, options.users).map(student),
        ...staff.map((_, i) => counter(i, staff)),
    ]);
    await sleep(current.deadline - Date.now());
    // The measured window ends here; screens then get a moment to catch up.
    const seconds = (Date.now() - startedAt) / 1000;
    const dbAfter = await serverStatus();
    const dbCpuAfter = databaseCpuSeconds(dbPid);
    const generatorCpu = process.cpuUsage(generatorBefore);
    await sample();
    const cpuMicros = [...usage.values()].reduce((sum, u) => sum + u.last - u.first, 0);
    await Promise.race([everyone, sleep(SETTLE_MS + 5000)]);
    await Promise.all(events);
    const views = [...current.views];
    const shownNow = await Order.find({ _id: { $in: views.map(([id]) => id) } }).select("status updatedAt history").lean();
    const stale = staleScreens({ views, orders: shownNow, screens: current.screens, now: Date.now() });

    // Money checks wait for payments under way to finish and for the gateway to deliver,
    // including retries. Counting earlier reports money that is still on its way as lost.
    const inFlightAtEnd = current.paying.size + current.webhooks.size;
    const waitedFrom = Date.now();
    while ((current.paying.size || current.webhooks.size) && Date.now() - waitedFrom < 120000) await sleep(250);
    const unfinished = current.paying.size + current.webhooks.size;
    const redelivered = current.undelivered.length;
    for (const { body, headers } of current.undelivered) await call("webhook-retry", {}, "POST", "/api/pay/webhook", body, headers);
    await sleep(1000);
    const [orders, items] = await Promise.all([
        Order.find({}).select("student canteen status paymentStatus acceptedAt history attempts idempotencyKey totalPaise items stockReserved razorpayPaymentId reviewFlag slotId").lean(),
        MenuItem.find({}).select("pricePaise stock").lean(),
    ]);
    const state = integrity({
        orders,
        seen: current,
        prices: new Map(items.map((i) => [String(i._id), i.pricePaise])),
        stock: counted === null ? null : { initial: counted, items },
        refundsFor: gateway.refundsFor,
    });
    const unrecordedPayments = state.moneyNotRecorded ? await unrecorded(current, orders) : [];
    state.screensTracked = views.length;
    state.paymentsInFlightAtEnd = inFlightAtEnd; // waited for before counting money
    state.paymentsStillInFlight = unfinished;
    state.screensStaleAtEnd = stale.total;
    // The ones that matter: still connected to the run, yet missing an old change.
    state.screensMissedAChange = stale.missed.length;
    current.closed = true;
    [...current.streams].forEach((s) => s.close());
    clearInterval(sampler);
    lag.disable();

    const ops = Object.fromEntries(["query", "insert", "update", "delete", "getmore", "command"]
        .map((k) => [k, Math.round((Number(dbAfter.opcounters[k]) - Number(dbBefore.opcounters[k])) / seconds)]));
    const total = Object.values(ops).reduce((a, b) => a + b, 0);
    const named = (names) => summarise(names.flatMap((n) => current.times.get(n) || []));
    const generatorShare = Math.round((generatorCpu.user + generatorCpu.system) / (seconds * 10000));
    const generatorLag = Math.round(lag.percentile(99) / 1e6);
    const apiShare = Math.round(cpuMicros / (seconds * 10000));
    const result = {
        scenario: options.name,
        users: options.users,
        instances: servers.length,
        cpuCapCores: options.cores,
        seconds: Math.round(seconds),
        requests: current.total,
        rps: Math.round(current.total / seconds),
        servedRps: Math.round(current.answered.length / seconds),
        errorRatePercent: Math.round((current.failed / Math.max(1, current.total)) * 10000) / 100,
        failures: current.failures,
        shedByPriority: current.shed,
        expectedRejections: current.rejected,
        ordersPerMinute: Math.round((current.placed.size / seconds) * 60),
        gaveUp: current.gaveUp,
        latencyMs: summarise([...current.times.values()].flat()),
        servedLatencyMs: summarise(current.answered), // refusals and timeouts left out
        orderAndPaymentLatencyMs: named(["place-order", "payment-start", "payment-verify"]),
        updateDelayMs: { toStudent: summarise(current.toStudent), newOrderToCounter: summarise(current.toStaff) },
        eventStreams: { ...current.stream, peakOpen: peakStreams },
        restart: current.restart,
        storm: current.storm,
        webhooksRedeliveredAfterRun: redelivered,
        apiProcess: {
            cpuPercentOfOneCore: apiShare,
            ...(options.cores ? { cpuCapHeld: apiShare <= options.cores * 100 * servers.length * 1.15 } : {}),
            peakRssMb: Math.round(peakRss / 1048576),
            peakOpenSockets: peakSockets,
            eventLoopDelayP99Ms: loopDelay,
            threadPoolWaitMaxMs: poolWait,
        },
        ...(options.rush ? { rush: rushSummary(current, options.rush) } : {}),
        database: {
            cpuPercentOfOneCore: dbCpuBefore === null || dbCpuAfter === null ? null : Math.round(((dbCpuAfter - dbCpuBefore) / seconds) * 100),
            residentMb: dbAfter.mem?.resident ?? null,
            peakConnectionsFromApi: peakDbConnections,
            opsPerSecond: { ...ops, total },
        },
        // A busy generator inflates latencies and offers less load than intended.
        generator: { cpuPercentOfOneCore: generatorShare, eventLoopLagP99Ms: generatorLag, limited: generatorShare > 80 || generatorLag > 100 },
        integrity: state,
        ...(stale.missed.length ? { missedChangeExamples: stale.missed.slice(0, 10) } : {}),
        ...(unrecordedPayments.length ? { unrecordedPayments } : {}),
        endpoints: Object.fromEntries([...current.times].map(([name, times]) => [name, summarise(times)])),
        ...(options.keepMemory ? {
            memorySamples: memory.filter((_, i) => i % 15 === 0),
            fiveMinuteWindows: current.windows.slice(0, Math.ceil(seconds / WINDOW_SECONDS)).map((w, i) => w && ({
                fromMinute: (i * WINDOW_SECONDS) / 60,
                requests: w.requests,
                failed: w.failed,
                ordersPlaced: w.placed,
                ...summarise(w.times),
                peakRssMb: Math.max(0, ...memory.filter((m) => Math.floor(m.t / WINDOW_SECONDS) === i).map((m) => m.rssMb)),
                peakStreams: Math.max(0, ...memory.filter((m) => Math.floor(m.t / WINDOW_SECONDS) === i).map((m) => m.streams)),
            })),
        } : {}),
    };
    result.integrityViolations = violations(state);
    result.verdict = verdict(result);
    return result;
}

/** Ordering and paying before, during and after the rush, beside the sign-ins themselves. */
function rushSummary(current, { users, spreadMs, legacy }) {
    const { times, gaveUp, from, until } = current.signIns;
    return {
        users,
        spreadMs,
        legacyHashes: Boolean(legacy),
        // The measured window can end while sign-ins are still being retried.
        seconds: until ? Math.round((until - from) / 1000) : null,
        signedIn: times.length,
        gaveUp,
        msToSignedIn: summarise(times),
        orderAndPayment: phases(current.samples, from, until || Infinity),
    };
}

/**
 * Enough about each unrecorded payment to tell a lost one from a late one: how it
 * should have been reported, and whether the server records it once it is asked.
 * It stays counted as unrecorded whatever the answer.
 */
async function unrecorded(current, orders) {
    const byId = new Map(orders.map((o) => [String(o._id), o]));
    const found = [...current.captured]
        .filter(([id, payment]) => byId.get(id)?.razorpayPaymentId !== payment || !["PAID", "REFUND_PENDING", "REFUNDED"].includes(byId.get(id)?.paymentStatus))
        .slice(0, 10);
    const report = [];
    for (const [id] of found) {
        const order = byId.get(id);
        const { who, route } = current.payer.get(id) || {};
        const checked = who ? await call("payment-check-after-run", who, "POST", `/api/pay/orders/${id}/check`) : null;
        report.push({
            capturedSecondsBeforeCheck: Math.round((Date.now() - current.capturedAt.get(id)) / 1000),
            route,
            status: order?.status,
            paymentStatus: order?.paymentStatus,
            reviewFlag: order?.reviewFlag,
            attempts: order?.attempts?.map((a) => `${a.status} via ${a.source}`),
            askedAfterRun: checked && { httpStatus: checked.status, outcome: checked.data?.outcome, paymentStatus: checked.data?.order?.paymentStatus },
        });
    }
    return report;
}

/** Which code was measured. */
function sourceFingerprint() {
    const root = path.join(__dirname, "..", "src");
    const hash = crypto.createHash("sha256");
    for (const file of fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".js")).sort()) {
        hash.update(file.replace(/\\/g, "/")).update(fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n"));
    }
    return hash.digest("hex").slice(0, 16);
}

async function accounts(count) {
    const password = await hashPassword(PASSWORD);
    const users = [];
    const sessionDocs = [];
    const students = [];
    const staff = [];
    const session = (user) => {
        const token = randomToken();
        const csrfToken = randomToken(24);
        sessionDocs.push({ tokenHash: sha256(token), user, csrfToken, expiresAt: new Date(Date.now() + 6 * 3600000) });
        return { cookie: `sc_session=${token}`, csrf: csrfToken };
    };
    for (let i = 0; i < count; i++) {
        const _id = new mongoose.Types.ObjectId();
        const email = `load${i}@example.edu`;
        users.push({ _id, name: `Load ${i}`, email, password, role: "student" });
        // One in twenty signs in during the test; the rest already have a session.
        students.push({ id: String(_id), email, signsIn: i % 20 === 0, session: session(_id) });
    }
    for (let i = 0; i < COUNTERS; i++) {
        const _id = new mongoose.Types.ObjectId();
        const canteen = i % 2 ? "SCAS" : "MAIN";
        users.push({ _id, name: `Counter ${i}`, staffId: `LOAD${i}`, password, role: "staff", canteens: [canteen], permissions: [...User.PERMISSIONS] });
        staff.push({ canteen, session: session(_id) });
    }
    await User.insertMany(users, { ordered: false });
    await Session.insertMany(sessionDocs, { ordered: false });
    return { students, staff };
}

async function main() {
    const plan = PLANS[PLAN]?.().filter((s) => !ONLY.length || ONLY.includes(s.name));
    if (!plan?.length) throw new Error(`Nothing to run for --plan ${PLAN} --only ${ONLY.join()}`);
    fs.mkdirSync(OUT, { recursive: true });
    const logFd = fs.openSync(path.join(OUT, "server.log"), "w");
    const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    gateway = await startGateway({ latencyMs: [80, 250] });
    try {
        const mongoUri = replSet.getUri("canteen_load");
        await mongoose.connect(mongoUri);
        await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
        await require("./seed-dev")();
        // The run must not depend on the time of day.
        await Slot.create({ time: minutesToLabel(1439), minutes: 1439, order: 1439 });
        await Settings.updateOne({ _id: "GLOBAL" }, { $set: { overrideMode: "OPEN" } }, { upsert: true });
        const connection = { mongoUri, gatewayUrl: gateway.url, logFd };

        const first = await launch(connection);
        const startup = first.instance.startup;
        await first.instance.kill();
        const report = {
            startedAt: new Date().toISOString(),
            plan: PLAN,
            sourceFingerprint: sourceFingerprint(),
            machine: { cpu: os.cpus()[0].model.trim(), logicalCpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 1073741824), node: process.version, os: `${os.type()} ${os.release()}` },
            settings: { staffScreens: COUNTERS, gatewayLatencyMs: [80, 250], maxInFlight: 500, mongoPool: 20 },
            coldStart: startup,
            scenarios: [],
        };
        console.log(JSON.stringify({ machine: report.machine, coldStart: report.coldStart }));

        const people = await accounts(Math.max(...plan.map((s) => s.users + (s.rush?.users || 0))));
        for (const options of plan) {
            const result = await scenario(options, people, connection);
            report.scenarios.push(result);
            fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
            const { endpoints, memorySamples, fiveMinuteWindows, ...summary } = result;
            console.log(JSON.stringify(summary));
            await sleep(5000);
        }
    } finally {
        await Promise.all(servers.map((s) => s.instance.kill()));
        await mongoose.disconnect().catch(() => {});
        await gateway.close();
        await replSet.stop();
    }
}

main().then(() => process.exit(0)).catch((err) => {
    console.error(err);
    process.exit(1);
});
