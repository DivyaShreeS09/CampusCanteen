require("dotenv").config();
const mongoose = require("mongoose");
const config = require("./config/env");
const logger = require("./lib/logger");

async function start() {
    const problems = config.validate();
    if (problems.length) {
        logger.error("invalid configuration", { problems });
        process.exit(1);
    }
    const connectDB = require("./config/db");
    const app = require("./app");
    const jobs = require("./services/jobs");
    const feed = require("./services/changeFeed");
    const streams = require("./services/streams");
    const mailer = require("./lib/mailer");

    await connectDB();
    if (config.isProd) {
        const missing = await require("./config/indexes").indexProblems();
        if (missing.length) {
            logger.error("required database indexes are missing; run `npm run migrate -- --apply`", {
                // One string: the logger shortens long lists.
                indexes: missing.map((p) => `${p.collection} ${JSON.stringify(p.key)}`).join("; "),
            });
            process.exit(1);
        }
    }
    // Not awaited: requests are served at once and read the database until live
    // updates are ready, rather than delaying every cold start by seconds.
    feed.start();
    // No seeding here: see `npm run seed:dev` and `npm run migrate`.
    const stopJobs = config.jobsEnabled ? jobs.start() : async () => {};
    const server = app.listen(config.port, () => logger.info("server listening", { port: config.port, env: config.nodeEnv }));
    server.requestTimeout = 30000;
    server.headersTimeout = 35000;
    server.keepAliveTimeout = 65000; // longer than the hosting load balancer's idle timeout

    let closing = false;
    const shutdown = async (signal, exitCode = 0) => {
        if (closing) return;
        closing = true;
        logger.info("shutting down", { signal });
        setTimeout(() => process.exit(1), 25000).unref();
        server.close(async () => {
            await Promise.all([stopJobs(), mailer.drain(), feed.stop()]);
            await mongoose.disconnect();
            process.exit(exitCode);
        });
        streams.closeAll();
        server.closeIdleConnections();
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
    // The process manager restarts us; in-flight requests are allowed to finish.
    for (const event of ["unhandledRejection", "uncaughtException"]) {
        process.on(event, (err) => {
            logger.error(event, { error: err?.message, stack: err?.stack });
            shutdown(event, 1);
        });
    }
}

start().catch((err) => {
    logger.error("startup failed", { error: err.message });
    process.exit(1);
});
