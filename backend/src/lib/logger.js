// Structured JSON logs with redaction of anything that looks sensitive.
const SENSITIVE = /pass|secret|token|cookie|authorization|signature|csrf|code|mongo_?uri|email/i;

function redact(value, depth = 0) {
    if (value === null || typeof value !== "object") {
        return typeof value === "string" ? value.replace(/mongodb(\+srv)?:\/\/[^\s"']+/gi, "mongodb://[redacted]") : value;
    }
    if (value instanceof Date) return value;
    if (depth > 4) return "[deep]";
    if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
    return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, SENSITIVE.test(k) && k !== "errorCode" ? "[redacted]" : redact(v, depth + 1)])
    );
}

function write(level, msg, meta) {
    if (process.env.NODE_ENV === "test" && !process.env.LOG_IN_TESTS) return;
    const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...redact(meta || {}) });
    (level === "error" ? process.stderr : process.stdout).write(line + "\n");
}

module.exports = {
    redact,
    info: (msg, meta) => write("info", msg, meta),
    warn: (msg, meta) => write("warn", msg, meta),
    error: (msg, meta) => write("error", msg, meta),
};
