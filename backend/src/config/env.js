// Central, validated configuration. Application code reads settings from here.
const int = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
    return n;
};
const list = (name) => (process.env[name] || "").split(",").map((s) => s.trim()).filter(Boolean);

const nodeEnv = process.env.NODE_ENV || "development";
const isProd = nodeEnv === "production";
const origins = list("APP_ORIGINS").length ? list("APP_ORIGINS") : list("CORS_ORIGIN");

const config = {
    nodeEnv,
    isProd,
    port: int("PORT", 5001),
    mongoUri: process.env.MONGO_URI,
    mongoMaxPool: int("MONGO_MAX_POOL", 20),
    appSecret: process.env.APP_SECRET || (isProd ? "" : "dev-only-secret-not-for-production-use"),
    appOrigins: origins.length ? origins.map((o) => o.replace(/\/$/, "")) : isProd ? [] : ["http://localhost:3000"],
    trustProxyHops: int("TRUST_PROXY_HOPS", isProd ? 1 : 0),
    studentEmailDomains: list("STUDENT_EMAIL_DOMAINS").map((d) => d.toLowerCase().replace(/^@/, "")),
    mail: {
        provider: process.env.MAIL_PROVIDER || (process.env.RESEND_API_KEY ? "resend" : nodeEnv === "test" ? "memory" : isProd ? "none" : "console"),
        apiKey: process.env.RESEND_API_KEY,
        apiUrl: process.env.MAIL_API_URL || "https://api.resend.com/emails",
        from: process.env.MAIL_FROM || "no-reply@localhost",
        ratePerSecond: int("MAIL_RATE_PER_SECOND", 5) || 1,
        timeoutMs: int("MAIL_TIMEOUT_MS", 10000),
        retryBaseMs: int("MAIL_RETRY_BASE_MS", 1000),
    },
    payments: {
        provider: process.env.PAYMENT_PROVIDER || (nodeEnv === "test" ? "mock" : "razorpay"),
        keyId: process.env.RAZORPAY_KEY_ID,
        keySecret: process.env.RAZORPAY_KEY_SECRET,
        webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
        windowMinutes: int("PAYMENT_WINDOW_MINUTES", 15),
        timeoutMs: int("PAYMENT_TIMEOUT_MS", 10000),
    },
    limits: {
        ipPerMinute: int("RATE_LIMIT_IP_PER_MINUTE", 12000),
        loginFailuresPerIp: int("RATE_LIMIT_LOGIN_FAILURES_PER_IP", 500),
        writesPerUserPerMinute: int("RATE_LIMIT_USER_WRITES_PER_MINUTE", 120),
        // An abuse guard, set above any real sign-up rush from one campus address.
        mailRequestsPerIpPerHour: int("RATE_LIMIT_MAIL_PER_IP_PER_HOUR", 5000),
        // Codes emailed but not yet used, per network per day. Using a code gives the
        // allowance back, so real sign-ups do not add up; made-up addresses do. Kept
        // below the free plan's 100 emails a day. 0 switches this guard off.
        unusedCodesPerNetwork: int("RATE_LIMIT_UNUSED_CODES_PER_NETWORK", 60),
        maxInFlight: int("MAX_IN_FLIGHT", 500),
        maxStreams: int("MAX_STREAMS", 5000),
        // Sign-ins and other password requests in progress at once. Hashing is slow on
        // purpose; without this, a rush of sign-ins crowds out orders and payments.
        maxPasswordRequests: int("MAX_PASSWORD_REQUESTS", 50),
        // A password still waiting to be checked after this long is turned away as busy;
        // the website gives up on a request after 20 seconds.
        passwordWaitMs: int("PASSWORD_WAIT_MS", 8000),
    },
    jobsEnabled: process.env.JOBS_ENABLED ? process.env.JOBS_ENABLED === "true" : nodeEnv !== "test",
};

if (config.payments.provider === "mock") {
    config.payments.keyId = "mock";
    config.payments.keySecret = config.payments.keySecret || "mock-key-secret";
    config.payments.webhookSecret = config.payments.webhookSecret || "mock-webhook-secret";
}

/** Returns a list of fatal configuration problems (empty when the server may start). */
config.validate = function validate() {
    const errors = [];
    if (!config.mongoUri) errors.push("MONGO_URI is required");
    if (!["razorpay", "mock"].includes(config.payments.provider)) errors.push("PAYMENT_PROVIDER must be razorpay or mock");
    if (!["resend", "console", "memory", "none"].includes(config.mail.provider)) errors.push("MAIL_PROVIDER must be resend, console, memory or none");
    if (config.mail.provider === "resend") {
        if (!config.mail.apiKey) errors.push("RESEND_API_KEY is required");
        if (!process.env.MAIL_FROM) errors.push("MAIL_FROM is required (an address on your verified domain)");
    }
    if (!config.isProd) return errors;
    if (config.appSecret.length < 32) errors.push("APP_SECRET must be at least 32 characters");
    if (!config.appOrigins.length) errors.push("APP_ORIGINS is required");
    if (config.appOrigins.some((o) => !o.startsWith("https://"))) errors.push("APP_ORIGINS must all use https");
    if (config.payments.provider === "mock") errors.push("PAYMENT_PROVIDER=mock is forbidden in production");
    for (const [key, name] of [["keyId", "RAZORPAY_KEY_ID"], ["keySecret", "RAZORPAY_KEY_SECRET"], ["webhookSecret", "RAZORPAY_WEBHOOK_SECRET"]]) {
        if (!config.payments[key]) errors.push(`${name} is required`);
    }
    if (["console", "memory"].includes(config.mail.provider)) errors.push("MAIL_PROVIDER console/memory is forbidden in production");
    if (config.mail.provider === "resend") {
        // The shared test domain only delivers to the account owner.
        if (/@resend\.dev>?\s*$/i.test(config.mail.from)) errors.push("MAIL_FROM must use your own verified domain, not resend.dev");
        if (!config.mail.apiUrl.startsWith("https://")) errors.push("MAIL_API_URL must use https");
    }
    return errors;
};

module.exports = config;
