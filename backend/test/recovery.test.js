// Real server process: crash and restart; database outage and return.
// The child reaches MongoDB through a local TCP proxy that the test can cut.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const net = require("net");
const http = require("http");
const os = require("os");
const path = require("path");
const mongoose = require("mongoose");
const h = require("./helpers");
const migrate = require("../scripts/migrate");
const SERVER = path.join(__dirname, "..", "src", "server.js");
const Order = require("../src/models/Order");
const MenuItem = require("../src/models/MenuItem");

let child;
let port;
let url;
let proxy;
let proxyPort;
const sockets = new Set();

function startProxy() {
    const target = new URL(h.replSet().getUri().replace("mongodb://", "http://"));
    proxy = net.createServer((client) => {
        const upstream = net.connect(Number(target.port), target.hostname);
        for (const socket of [client, upstream]) {
            sockets.add(socket);
            socket.on("error", () => {});
            socket.on("close", () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
        }
        client.pipe(upstream).pipe(client);
    });
    return new Promise((resolve) => proxy.listen(proxyPort || 0, "127.0.0.1", () => { proxyPort = proxy.address().port; resolve(); }));
}

function stopProxy() {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => proxy.close(resolve));
}

const freePort = () => new Promise((resolve) => {
    const server = net.createServer().listen(0, () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

async function until(check, ms = 40000) {
    const deadline = Date.now() + ms;
    for (;;) {
        if (await check().catch(() => false)) return;
        if (Date.now() > deadline) throw new Error("timed out");
        await new Promise((r) => setTimeout(r, 250));
    }
}

const ready = async () => (await fetch(`${url}/health/ready`)).status === 200;

async function launch(nodeArgs = []) {
    child = spawn(process.execPath, [...nodeArgs, SERVER], {
        cwd: os.tmpdir(), // never a developer's backend/.env
        env: { ...process.env, NODE_ENV: "test", PORT: String(port), MONGO_URI: `mongodb://127.0.0.1:${proxyPort}/canteen_test?directConnection=true`, JOBS_ENABLED: "true" },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    await until(ready);
}

async function kill() {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
}

before(async () => {
    await h.start();
    await startProxy();
    port = await freePort();
    url = `http://127.0.0.1:${port}`;
});
after(async () => {
    if (child && child.exitCode === null) await kill();
    await stopProxy().catch(() => {});
    await h.stop();
});

test("startup creates no accounts or data", async () => {
    await launch();
    assert.equal(await require("../src/models/User").countDocuments(), 0);
    assert.equal(await MenuItem.countDocuments(), 0);
});

test("orders and sessions survive a hard crash, and a retried submit is not duplicated", async () => {
    const w = await h.world();
    await h.settings({ overrideMode: "OPEN" });
    await h.slot(1439); // a slot that is in the future for the child process's real clock
    const slot = await require("../src/models/Slot").findOne({ minutes: 1439 });
    const food = w.food;
    const send = () => fetch(`${url}/api/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: w.student.state.cookie, "X-CSRF-Token": w.student.state.csrf, "Idempotency-Key": "recovery-key-0123456789" },
        body: JSON.stringify({ canteen: "MAIN", slotId: String(slot._id), items: [{ menuItemId: String(food._id), quantity: 1 }] }),
    });
    const first = await send();
    assert.equal(first.status, 201);
    const { _id } = await first.json();

    const Slot = require("../src/models/Slot");
    await Slot.updateOne({ _id: slot._id }, { $set: { active: false } });
    await kill();
    await assert.rejects(fetch(`${url}/health`));
    await launch();
    // Starting up never resets what staff configured.
    assert.equal((await Slot.findById(slot._id).lean()).active, false);
    assert.equal((await require("../src/models/Settings").findById("GLOBAL").lean()).overrideMode, "OPEN");

    const retry = await send();
    assert.equal(retry.status, 200);
    assert.equal((await retry.json())._id, _id);
    assert.equal(await Order.countDocuments(), 1);
});

test("an edited menu item keeps its section and diet across a server restart", async () => {
    const [staff, drink] = await Promise.all([h.as("staff"), h.item({ name: "Lemon Juice", category: "drinks" })]);
    const counter = () => h.client(url, staff.state);
    const saved = await counter().put(`/api/menu/${drink._id}`, { name: "Lemon Juice", price: 25, group: "desserts", diet: "veg", image: "", description: "" });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    await kill();
    await launch();
    const after = (await counter().get("/api/menu?canteen=MAIN")).body.find((i) => i._id === String(drink._id));
    assert.deepEqual([after.group, after.diet, after.pricePaise], ["desserts", "veg", 2500]);
    await MenuItem.deleteOne({ _id: drink._id });
});

test("a database outage is reported as unready, then the same process recovers", async () => {
    const pid = child.pid;
    await stopProxy();
    await until(async () => (await fetch(`${url}/health/ready`)).status === 503);
    assert.equal((await fetch(`${url}/health`)).status, 200, "liveness stays up");
    const during = await fetch(`${url}/api/auth/me`, { headers: { Cookie: "sc_session=anything" } });
    assert.ok(during.status >= 500, "requests fail cleanly instead of hanging");

    await startProxy();
    await until(ready, 60000);
    assert.equal(child.pid, pid);
    assert.equal(child.exitCode, null);
    assert.equal(await Order.countDocuments(), 1);
});

test("shutdown lets a request in progress finish, then exits cleanly", async () => {
    await kill();
    // The preload turns a message into SIGTERM, which Windows cannot deliver to a child.
    await launch(["--import=data:text/javascript,process.on('message',()=>process.emit('SIGTERM'))"]);
    const body = JSON.stringify({ identifier: "nobody@example.edu", password: "Not-a-real-password-1" });
    let request;
    const response = new Promise((resolve, reject) => {
        request = http.request(`${url}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, resolve);
        request.on("error", reject);
    });
    request.write(body.slice(0, 10));
    await new Promise((r) => setTimeout(r, 500));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.send("terminate");
    await new Promise((r) => setTimeout(r, 500));
    await assert.rejects(fetch(`${url}/health`), "new connections are refused while draining");
    request.end(body.slice(10));
    const res = await response;
    assert.equal(res.statusCode, 401, "the request in progress was answered");
    res.resume();
    assert.equal(await exited, 0);
});

test("production refuses to start until the migration has created its indexes", async () => {
    const uri = h.replSet().getUri("canteen_unmigrated");
    const free = await freePort();
    // Placeholder settings that pass validation; nothing is ever sent to a provider.
    const env = {
        ...process.env, NODE_ENV: "production", PORT: String(free), MONGO_URI: uri, LOG_IN_TESTS: "1", JOBS_ENABLED: "false",
        APP_SECRET: "a-placeholder-secret-used-only-by-this-test", APP_ORIGINS: "https://canteen.example.edu",
        PAYMENT_PROVIDER: "razorpay", RAZORPAY_KEY_ID: "placeholder", RAZORPAY_KEY_SECRET: "placeholder", RAZORPAY_WEBHOOK_SECRET: "placeholder",
        MAIL_PROVIDER: "none", RESEND_API_KEY: "",
    };
    const start = () => {
        const server = spawn(process.execPath, [SERVER], { cwd: os.tmpdir(), env, stdio: ["ignore", "pipe", "pipe"] });
        let output = "";
        server.stdout.on("data", (d) => { output += d; });
        server.stderr.on("data", (d) => { output += d; });
        return { server, output: () => output, exited: new Promise((resolve) => server.once("exit", resolve)) };
    };
    const connection = await mongoose.createConnection(uri).asPromise();
    const first = start();
    try {
        const code = await Promise.race([first.exited, new Promise((r) => setTimeout(r, 20000, "still running"))]);
        assert.equal(code, 1, first.output());
        assert.match(first.output(), /indexes are missing/);
        assert.match(first.output(), /idempotencyKey/);
    } finally {
        first.server.kill("SIGKILL");
    }

    await mongoose.disconnect();
    await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
    await migrate(mongoose.connection.db, { apply: true, log: () => {} });
    const second = start();
    try {
        await until(async () => (await fetch(`http://127.0.0.1:${free}/health/ready`)).status === 200);
    } finally {
        second.server.kill("SIGKILL");
        await second.exited;
        await connection.close();
        await mongoose.disconnect();
        await mongoose.connect(h.replSet().getUri("canteen_test"));
    }
});
