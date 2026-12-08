// Preloaded into a server process under load test: reports its resource use and
// lets the test drop or refuse event streams. Local test tooling only.
if (process.env.NODE_ENV === "production") throw new Error("probe is for tests only.");
const http = require("http");
const net = require("net");
const dns = require("dns");
const { monitorEventLoopDelay } = require("perf_hooks");

let sockets = () => 0;
if (process.env.PROBE_PORT) {
    const config = require("../../src/config/env");
    const streams = require("../../src/services/streams");
    const feed = require("../../src/services/changeFeed");
    const lag = monitorEventLoopDelay({ resolution: 10 });
    lag.enable();

    // How long work waits for the shared thread pool: a name lookup (needed to reach
    // Razorpay, the email service or Atlas) queues there behind password hashing.
    let lookupMaxMs = 0;
    let lookingSince = 0;
    setInterval(() => {
        if (lookingSince) {
            lookupMaxMs = Math.max(lookupMaxMs, Date.now() - lookingSince); // still waiting
            return;
        }
        lookingSince = Date.now();
        dns.lookup("localhost", () => {
            lookupMaxMs = Math.max(lookupMaxMs, Date.now() - lookingSince);
            lookingSince = 0;
        });
    }, 100).unref();

    const probe = http.createServer((req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/drop-streams") streams.closeAll();
        if (url.pathname === "/max-streams") config.limits.maxStreams = Number(url.searchParams.get("n"));
        const stats = {
            pid: process.pid,
            memory: process.memoryUsage(),
            cpu: process.cpuUsage(),
            streams: streams.count(),
            sockets: sockets(),
            liveUpdates: feed.healthy(),
            eventLoopDelayP99Ms: Math.round(lag.percentile(99) / 1e6),
            threadPoolWaitMaxMs: lookupMaxMs,
        };
        if (url.searchParams.has("reset")) {
            lag.reset();
            lookupMaxMs = 0;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(stats));
    });
    probe.listen(Number(process.env.PROBE_PORT), "127.0.0.1").unref();

    // Notice the application's server when it starts, to count its connections.
    let open = 0;
    const listen = net.Server.prototype.listen;
    net.Server.prototype.listen = function (...args) {
        this.on("connection", (socket) => {
            open += 1;
            socket.once("close", () => { open -= 1; });
        });
        return listen.apply(this, args);
    };
    sockets = () => open;
}
