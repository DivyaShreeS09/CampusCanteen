// Runs the real `src/server.js` as its own process, against a test database and
// the shared mock gateway. It starts in a directory with no .env file, so no
// real database, gateway or mailbox can be picked up.
const { spawn } = require("child_process");
const net = require("net");
const os = require("os");
const path = require("path");

const SERVER = path.join(__dirname, "..", "..", "src", "server.js");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = () => new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        server.close(() => resolve(port));
    });
});

async function startInstance({ mongoUri, gatewayUrl, env = {}, preload = [], logFd = "ignore" }) {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const requires = [path.join(__dirname, "remote-gateway.js"), ...preload].flatMap((file) => ["--require", file]);
    let child = null;
    let exited = Promise.resolve();

    const instance = {
        url,
        port,
        pid: () => child?.pid,
        /** Resolves with how long the server took to answer, and to push updates. */
        async start() {
            child = spawn(process.execPath, [...requires, SERVER], {
                cwd: os.tmpdir(),
                stdio: ["ignore", logFd, logFd],
                env: {
                    ...process.env,
                    NODE_ENV: "development",
                    PAYMENT_PROVIDER: "mock",
                    MAIL_PROVIDER: "memory",
                    RESEND_API_KEY: "",
                    MONGO_URI: mongoUri,
                    PORT: String(port),
                    TEST_GATEWAY_URL: gatewayUrl,
                    ...env,
                },
            });
            const current = child;
            exited = new Promise((resolve) => current.once("exit", resolve));
            const started = Date.now();
            let readyMs = null;
            while (Date.now() - started < 60000) {
                if (current.exitCode !== null) throw new Error(`server on ${port} exited with ${current.exitCode}`);
                try {
                    const res = await fetch(`${url}/health/ready`, { signal: AbortSignal.timeout(1000) });
                    if (res.ok) {
                        readyMs ??= Date.now() - started;
                        if ((await res.json()).liveUpdates) return { readyMs, liveUpdatesMs: Date.now() - started };
                    }
                } catch { /* not listening yet */ }
                await sleep(25);
            }
            throw new Error(`server on ${port} did not become ready`);
        },
        /** As abrupt as a crashed or evicted host: no cleanup of any kind. */
        async kill() {
            child?.kill("SIGKILL");
            await exited;
        },
    };
    instance.startup = await instance.start();
    return instance;
}

module.exports = { startInstance, freePort };
