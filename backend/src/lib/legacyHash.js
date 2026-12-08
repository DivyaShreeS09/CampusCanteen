// Accounts created before the upgrade carry bcrypt hashes. bcryptjs computes on the
// thread that calls it, which would stall every other request, so the comparisons
// run one at a time on a thread of their own.
const { Worker, parentPort, workerData } = require("worker_threads");

const ROLE = "legacy-password-check";

if (workerData === ROLE) {
    const bcrypt = require("bcryptjs");
    parentPort.on("message", ({ id, password, hash }) => {
        let matches = false;
        try {
            matches = bcrypt.compareSync(password, hash);
        } catch {
            // Not a hash this library understands: nothing matches it.
        }
        parentPort.postMessage({ id, matches });
    });
} else {
    let current = null; // { worker, waiting: id -> { resolve, reject } }
    let lastId = 0;

    const start = () => {
        // Without the process's own start-up flags: whatever it preloads (a monitoring
        // agent, say) must not run a second time in here.
        const worker = new Worker(__filename, { workerData: ROLE, execArgv: [] });
        const own = { worker, waiting: new Map() };
        const settled = (id) => {
            const entry = own.waiting.get(id);
            own.waiting.delete(id);
            if (!own.waiting.size) worker.unref(); // an idle thread never holds the process open
            return entry;
        };
        const stopped = (err) => {
            if (current === own) current = null; // the next comparison starts a new one
            for (const { reject } of own.waiting.values()) reject(err);
            own.waiting.clear();
        };
        worker.on("message", ({ id, matches }) => settled(id)?.resolve(matches));
        worker.on("error", stopped);
        worker.on("exit", () => stopped(new Error("password check thread stopped")));
        return own;
    };

    module.exports = (password, hash) => {
        current ||= start();
        const { worker, waiting } = current;
        return new Promise((resolve, reject) => {
            const id = ++lastId;
            waiting.set(id, { resolve, reject });
            worker.ref();
            worker.postMessage({ id, password, hash });
        });
    };
}
