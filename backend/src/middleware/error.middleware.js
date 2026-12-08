// Global error handler — must be registered as the last middleware in app.js.
const logger = require("../lib/logger");

const DB_UNAVAILABLE = new Set(["MongooseServerSelectionError", "MongoServerSelectionError", "MongoNetworkError", "MongoNetworkTimeoutError", "MongoWaitQueueTimeoutError", "PoolClearedError"]);

// eslint-disable-next-line no-unused-vars
module.exports = (err, req, res, next) => {
    let status = err.status || err.statusCode || 500;
    let message = err.message;
    let code = err.code;

    if (err.type === "entity.parse.failed") [status, message, code] = [400, "Request body is not valid JSON.", "BAD_JSON"];
    else if (err.type === "entity.too.large") [status, message, code] = [413, "Request body is too large.", "TOO_LARGE"];
    else if (err.code === 11000) [status, message, code] = [409, "That record already exists.", "DUPLICATE"];
    else if (err.name === "ValidationError" || err.name === "CastError") [status, message, code] = [400, "Invalid input.", "VALIDATION_ERROR"];
    else if (DB_UNAVAILABLE.has(err.name)) {
        [status, message, code] = [503, "The service is temporarily unavailable. Please try again.", "UNAVAILABLE"];
        res.set("Retry-After", "5");
    }

    if (status >= 500 && code !== "OVERLOADED") {
        logger.error("request failed", { id: req.id, method: req.method, path: req.path, error: err.message, cause: err.cause && String(err.cause) });
        if (!err.status && status === 500) [message, code] = ["Internal server error", "INTERNAL"];
    }

    res.status(status).json({ message, code: typeof code === "string" ? code : undefined, ...(err.details ? { details: err.details } : {}) });
};
