const User = require("../models/User");
const Session = require("../models/Session");
const AuditLog = require("../models/AuditLog");
const Order = require("../models/Order");
const sessions = require("../services/sessions");
const audit = require("../services/audit");
const payments = require("../services/payments");
const jobs = require("../services/jobs");
const feed = require("../services/changeFeed");
const streams = require("../services/streams");
const mailer = require("../lib/mailer");
const { view } = require("./auth.controller");
const { HttpError, wrap, parse, z, canteen, objectId, idParam } = require("../lib/http");
const { page, after } = require("../lib/cursor");
const { hashPassword, temporaryPassword } = require("../lib/security");

const staffId = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{2,31}$/, "Use 3–32 letters, numbers, - or _");
const name = z.string().trim().min(2).max(80);
const canteens = z.array(canteen).min(1, "Assign at least one canteen").transform((v) => [...new Set(v)]);
const permissions = z.array(z.enum(User.PERMISSIONS)).transform((v) => [...new Set(v)]);

const staffView = (u, activeSessions = 0) => ({
    ...view(u),
    active: u.active !== false,
    lastLoginAt: u.lastLoginAt || null,
    createdAt: u.createdAt,
    activeSessions,
});

async function findStaff(req) {
    const user = await User.findOne({ _id: idParam(req), role: "staff" }).lean();
    if (!user) throw new HttpError(404, "Staff account not found.", "NOT_FOUND");
    return user;
}

exports.listStaff = wrap(async (req, res) => {
    const users = await User.find({ role: { $in: ["staff", "admin"] } }).sort({ createdAt: -1 }).limit(500).lean();
    const counts = await Session.aggregate([
        { $match: { user: { $in: users.map((u) => u._id) }, expiresAt: { $gt: new Date() } } },
        { $group: { _id: "$user", n: { $sum: 1 } } },
    ]);
    const byUser = new Map(counts.map((c) => [String(c._id), c.n]));
    res.json({ staff: users.map((u) => staffView(u, byUser.get(String(u._id)) || 0)), permissions: User.PERMISSIONS });
});

exports.createStaff = wrap(async (req, res) => {
    const body = parse(z.strictObject({
        staffId, name, canteens,
        permissions: permissions.default(["orders:manage", "menu:manage", "ordering:control"]),
    }), req.body);
    if (await User.exists({ staffId: body.staffId })) throw new HttpError(409, "That staff ID is already in use.", "DUPLICATE");
    const secret = temporaryPassword();
    const user = await User.create({ ...body, role: "staff", password: await hashPassword(secret), mustChangePassword: true });
    await audit.record(req, "staff.created", { target: body.staffId, meta: { canteens: body.canteens, permissions: body.permissions } });
    // Shown exactly once; only the hash is stored.
    res.status(201).json({ staff: staffView(user.toObject()), temporaryPassword: secret });
});

exports.updateStaff = wrap(async (req, res) => {
    const body = parse(z.strictObject({ name: name.optional(), canteens: canteens.optional(), permissions: permissions.optional(), active: z.boolean().optional() }), req.body);
    const user = await findStaff(req);
    const updated = await User.findByIdAndUpdate(user._id, { $set: body }, { new: true }).lean();
    // Any change to what someone may do takes effect by signing them out.
    if (body.active === false || body.canteens || body.permissions) await sessions.revokeAll(user._id);
    else sessions.forget("user", user._id); // never serve the old details from cache
    await audit.record(req, "staff.updated", { target: user.staffId, meta: body });
    res.json({ staff: staffView(updated) });
});

exports.resetStaffPassword = wrap(async (req, res) => {
    const user = await findStaff(req);
    const secret = temporaryPassword();
    await User.updateOne({ _id: user._id }, { $set: { password: await hashPassword(secret), mustChangePassword: true, passwordChangedAt: new Date() } });
    await sessions.revokeAll(user._id);
    await audit.record(req, "staff.password_reset", { target: user.staffId });
    res.json({ temporaryPassword: secret });
});

exports.revokeSessions = wrap(async (req, res) => {
    const user = await findStaff(req);
    const { deletedCount } = await sessions.revokeAll(user._id);
    await audit.record(req, "staff.sessions_revoked", { target: user.staffId });
    res.json({ revoked: deletedCount });
});

exports.auditLog = wrap(async (req, res) => {
    const query = parse(z.strictObject({
        cursor: z.string().max(200).optional(),
        actor: objectId.optional(),
        action: z.string().max(60).regex(/^[a-z_.]+$/).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
    }), req.query);
    const filter = { ...after(query.cursor), ...(query.actor ? { actor: query.actor } : {}), ...(query.action ? { action: query.action } : {}) };
    const result = await page(AuditLog.find(filter), query.limit);
    res.json(result);
});

exports.reconcile = wrap(async (req, res) => {
    await jobs.sweep();
    const open = await Order.find({ status: { $in: ["ACCEPTED", "REFUND_PENDING"] }, razorpayOrderId: { $type: "string" } })
        .select("_id").sort({ createdAt: -1 }).limit(100).lean();
    const outcomes = {};
    for (const order of open) {
        const outcome = await payments.reconcile(order._id).catch(() => "gateway_error");
        outcomes[outcome] = (outcomes[outcome] || 0) + 1;
    }
    const flagged = await Order.find({ reviewFlag: { $gt: "" } }).select("code reviewFlag canteen createdAt").sort({ createdAt: -1 }).limit(100).lean();
    await audit.record(req, "payments.reconciled", { meta: { checked: open.length } });
    res.json({ checked: open.length, outcomes, flagged });
});

// Lets an operator confirm TRUST_PROXY_HOPS: `ip` should be their own address.
exports.diagnostics = (req, res) => res.json({
    ip: req.ip,
    ips: req.ips,
    forwardedFor: req.headers["x-forwarded-for"] || null,
    uptimeSeconds: Math.round(process.uptime()),
    memory: process.memoryUsage(),
    liveUpdates: { healthy: feed.healthy(), streams: streams.count() },
    email: mailer.status(),
});
