const { z } = require("zod");

class HttpError extends Error {
    constructor(status, message, code, details) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
    }
}

// Express 4 does not forward rejected promises; every async handler is wrapped.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Parse with a strict schema; unknown keys and wrong types are rejected. */
function parse(schema, data) {
    const result = schema.safeParse(data ?? {});
    if (result.success) return result.data;
    const issue = result.error.issues[0];
    const field = issue.path.join(".");
    throw new HttpError(400, field ? `${field}: ${issue.message}` : issue.message, "VALIDATION_ERROR");
}

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, "Invalid id");
const canteen = z.enum(["MAIN", "SCAS"]);

const idParam = (req) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) throw new HttpError(404, "Not found", "NOT_FOUND");
    return req.params.id;
};

module.exports = { HttpError, wrap, parse, z, objectId, canteen, idParam };
