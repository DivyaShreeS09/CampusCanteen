const AuditLog = require("../models/AuditLog");
const logger = require("../lib/logger");

/** Records who did what. A logging failure never undoes a completed action. */
async function record(req, action, { target, canteen, meta, actor } = {}) {
    const who = actor || req?.user;
    try {
        await AuditLog.create({
            actor: who?._id,
            actorName: who?.name,
            actorRole: who?.role || "system",
            action,
            target: target ? String(target) : undefined,
            canteen,
            meta,
            ip: req?.ip,
        });
    } catch (err) {
        logger.error("audit write failed", { action, error: err.message });
    }
}

module.exports = { record };
