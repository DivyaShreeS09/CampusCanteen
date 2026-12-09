const { ipKeyGenerator } = require("express-rate-limit");
const config = require("../config/env");
const User = require("../models/User");
const OneTimeCode = require("../models/OneTimeCode");
const LoginAttempt = require("../models/LoginAttempt");
const MailThrottle = require("../models/MailThrottle");
const sessions = require("../services/sessions");
const audit = require("../services/audit");
const mailer = require("../lib/mailer");
const logger = require("../lib/logger");
const { HttpError, wrap, parse, z } = require("../lib/http");
const security = require("../lib/security");
const { notHeldAgainstAddress } = require("../middleware/security.middleware");

const CODE_TTL_MS = 15 * 60000;
const RESEND_MS = 60000;
const MAIL_WINDOW_MS = 24 * 3600000;
const MAILS_PER_ADDRESS = 8; // per purpose per window
const ATTEMPT_WINDOW_MS = 15 * 60000;
const MAX_PER_ACCOUNT_AND_IP = 8;
const MAX_PER_ACCOUNT = 40;

const email = z.string().trim().toLowerCase().max(254).pipe(z.email("Enter a valid email address"));
const password = z.string().min(1, "Password is required").max(128);
const otp = z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code");

// Verifying against this keeps timing similar when the account does not exist.
const dummyHash = security.hashPassword(security.randomToken());

const view = (user) => ({
    id: String(user._id),
    name: user.name,
    role: user.role,
    email: user.email || null,
    staffId: user.staffId || null,
    canteens: user.role === "admin" ? ["MAIN", "SCAS"] : user.canteens || [],
    permissions: user.role === "admin" ? User.PERMISSIONS : user.permissions || [],
    mustChangePassword: Boolean(user.mustChangePassword),
});

async function signIn(res, user) {
    const session = await sessions.create(res, user);
    res.json({ user: view(user), csrfToken: session.csrfToken });
}

function checkPassword(value, identifiers) {
    const problem = security.passwordProblem(value, identifiers);
    if (problem) throw new HttpError(400, problem, "WEAK_PASSWORD");
}

function assertDomain(address) {
    const domains = config.studentEmailDomains;
    if (domains.length && !domains.includes(address.split("@")[1])) {
        throw new HttpError(400, `Use your university email address (${domains.map((d) => "@" + d).join(", ")}).`, "EMAIL_DOMAIN");
    }
}

/**
 * Resend cooldown and daily cap. Applied to every request, whether or not the
 * account exists, so the answer reveals nothing about it.
 */
async function throttleMail(address, purpose) {
    const _id = security.keyedHash(`mail:${purpose}:${address}`);
    const now = new Date();
    const fresh = { $gt: ["$expiresAt", now] };
    try {
        await MailThrottle.updateOne(
            { _id, $or: [{ expiresAt: { $lte: now } }, { lastAt: { $lte: new Date(now - RESEND_MS) }, count: { $lt: MAILS_PER_ADDRESS } }] },
            [{ $set: { count: { $cond: [fresh, { $add: ["$count", 1] }, 1] }, expiresAt: { $cond: [fresh, "$expiresAt", new Date(now.getTime() + MAIL_WINDOW_MS)] }, lastAt: now } }],
            { upsert: true, updatePipeline: true }
        );
    } catch (err) {
        if (err.code !== 11000) throw err;
        // The row exists but did not match: too soon, or too many today.
        const row = await MailThrottle.findById(_id).lean();
        const capped = row && row.count >= MAILS_PER_ADDRESS;
        const until = capped ? row.expiresAt.getTime() : (row?.lastAt.getTime() || now.getTime()) + RESEND_MS;
        throw new HttpError(
            429,
            capped ? "Too many emails were requested for this address today. Try again tomorrow." : "An email was just sent. Wait a minute before asking again.",
            "MAIL_COOLDOWN",
            { retryAfterSeconds: Math.max(1, Math.ceil((until - now.getTime()) / 1000)) }
        );
    }
}

/**
 * Protects the email quota from requests for addresses nobody reads. One network
 * may have only so many unused codes at a time, however it spreads them over
 * addresses; a whole campus sharing one address is not held back by sign-ups
 * that complete. Returns the key to give the allowance back with.
 */
async function reserveForNetwork(req) {
    const limit = config.limits.unusedCodesPerNetwork;
    if (!limit) return null;
    const _id = security.keyedHash(`mail-network:${ipKeyGenerator(req.ip)}`);
    for (let attempt = 0; attempt < 5; attempt++) {
        const now = new Date();
        const fresh = { $gt: ["$expiresAt", now] };
        try {
            await MailThrottle.updateOne(
                { _id, $or: [{ expiresAt: { $lte: now } }, { count: { $lt: limit } }] },
                [{ $set: { count: { $cond: [fresh, { $add: ["$count", 1] }, 1] }, expiresAt: { $cond: [fresh, "$expiresAt", new Date(now.getTime() + MAIL_WINDOW_MS)] }, lastAt: now } }],
                { upsert: true, updatePipeline: true }
            );
            return _id;
        } catch (err) {
            if (err.code !== 11000) throw err;
            const row = await MailThrottle.findById(_id).lean();
            if (row && row.count >= limit && row.expiresAt > now) {
                logger.warn("unused-code allowance reached for one network", { ip: req.ip, limit });
                throw new HttpError(
                    429,
                    "Too many unused codes have been requested from this network. Use a code you already received, try another network such as mobile data, or contact the canteen office.",
                    "MAIL_NETWORK_LIMIT",
                    { retryAfterSeconds: Math.max(1, Math.ceil((row.expiresAt - now) / 1000)) }
                );
            }
            // Otherwise two first requests raced to create the row: try again.
        }
    }
    throw new HttpError(503, "The server is busy. Please try again.", "OVERLOADED");
}

const releaseForNetwork = (_id) => (_id ? MailThrottle.updateOne({ _id, count: { $gt: 0 } }, { $inc: { count: -1 } }) : Promise.resolve());

/** Both limits, charging the network only for requests the address limit lets through. */
async function allowMail(req, address, purpose) {
    const network = await reserveForNetwork(req);
    try {
        await throttleMail(address, purpose);
    } catch (err) {
        await releaseForNetwork(network);
        throw err;
    }
    return network;
}

async function issueCode(address, purpose, network) {
    const code = security.randomDigits(6);
    const now = Date.now();
    // A new code replaces the previous one.
    await OneTimeCode.updateOne(
        { email: address, purpose },
        { $set: { network, codeHash: security.keyedHash(`${purpose}:${address}:${code}`), attempts: 0, sentAt: new Date(now), expiresAt: new Date(now + CODE_TTL_MS) } },
        { upsert: true }
    );
    const action = purpose === "register" ? "verify your email" : "reset your password";
    mailer.send(address, "CampusCanteen verification code", `Your code to ${action} is ${code}. It expires in 15 minutes. If you did not ask for it, ignore this email.`, () => releaseForNetwork(network));
}

async function consumeCode(address, purpose, code) {
    const invalid = () => new HttpError(400, "That code is invalid or has expired.", "BAD_CODE");
    const record = await OneTimeCode.findOneAndUpdate(
        { email: address, purpose, expiresAt: { $gt: new Date() }, attempts: { $lt: 5 } },
        { $inc: { attempts: 1 } },
        { new: true }
    ).lean();
    if (!record || !security.safeEqual(record.codeHash, security.keyedHash(`${purpose}:${address}:${code}`))) throw invalid();
    const removed = await OneTimeCode.deleteOne({ _id: record._id, codeHash: record.codeHash });
    if (!removed.deletedCount) throw invalid();
    await releaseForNetwork(record.network);
}

const loginKeys = (identifier, ip) => [
    [security.keyedHash(`login:${identifier}:${ip}`), MAX_PER_ACCOUNT_AND_IP],
    [security.keyedHash(`login:${identifier}`), MAX_PER_ACCOUNT],
];

/**
 * Counts the attempt before the password is checked, atomically, so guesses sent
 * all at once cannot slip past the limit together. Success clears the counters.
 * The limits are applied in order: an address that is already stopped adds
 * nothing to the account-wide count.
 */
async function takeAttempt(limits) {
    for (const [_id, limit] of limits) {
        const now = new Date();
        const fresh = { $gt: ["$expiresAt", now] };
        const row = await LoginAttempt.findOneAndUpdate(
            { _id },
            [{ $set: { count: { $cond: [fresh, { $add: ["$count", 1] }, 1] }, expiresAt: { $cond: [fresh, "$expiresAt", new Date(now.getTime() + ATTEMPT_WINDOW_MS)] } } }],
            { upsert: true, new: true, updatePipeline: true }
        ).lean();
        if (row.count > limit) throw new HttpError(429, "Too many attempts. Please wait 15 minutes or reset your password.", "RATE_LIMITED");
    }
}

const clearAttempts = (limits) => LoginAttempt.deleteMany({ _id: { $in: limits.map(([_id]) => _id) } });

// An attempt counts only when the password is really compared. A check dropped because
// the server was busy reveals nothing about the password, and counting it would lock a
// student out for trying again.
async function comparePassword(req, res, limits, given, stored) {
    try {
        return await security.verifyPassword(given, stored, () => req.socket.destroyed);
    } catch (err) {
        if (!(err instanceof security.NotChecked)) throw err;
        await LoginAttempt.updateMany({ _id: { $in: limits.map(([_id]) => _id) }, count: { $gt: 0 } }, { $inc: { count: -1 } });
        await notHeldAgainstAddress(req);
        res.set("Retry-After", String(2 + Math.floor(Math.random() * 4)));
        throw err;
    }
}

exports.view = view;

exports.me = wrap(async (req, res) => {
    const found = await sessions.load(req, { cached: true });
    res.json(found ? { user: view(found.user), csrfToken: found.session.csrfToken } : { user: null });
});

// Step 1 of registration. The response never says whether the address is already known.
exports.registerStart = wrap(async (req, res) => {
    const body = parse(z.strictObject({ email }), req.body);
    mailer.assertAvailable();
    assertDomain(body.email);
    const network = await allowMail(req, body.email, "register");
    if (await User.exists({ email: body.email })) {
        mailer.send(body.email, "CampusCanteen account", "You already have an account. Use “Forgot password” if you cannot sign in.", () => releaseForNetwork(network));
    } else {
        await issueCode(body.email, "register", network);
    }
    res.status(202).json({ message: "Check your email for a verification code.", retryAfterSeconds: RESEND_MS / 1000 });
});

// Step 2: possession of the mailbox is proven before any account exists.
exports.registerComplete = wrap(async (req, res) => {
    const body = parse(z.strictObject({ email, code: otp, name: z.string().trim().min(2, "Enter your name").max(80), password }), req.body);
    assertDomain(body.email);
    checkPassword(body.password, [body.email]);
    await consumeCode(body.email, "register", body.code);
    const hash = await security.hashPassword(body.password);
    const user = await User.create({ name: body.name, email: body.email, password: hash, role: "student", emailVerifiedAt: new Date() });
    res.status(201);
    await signIn(res, user.toObject());
});

exports.login = wrap(async (req, res) => {
    const body = parse(z.strictObject({ identifier: z.string().trim().min(1).max(254), password }), req.body);
    const byEmail = body.identifier.includes("@");
    const identifier = byEmail ? body.identifier.toLowerCase() : body.identifier.toUpperCase();
    const limits = loginKeys(identifier, req.ip);
    await takeAttempt(limits);

    // Students use their email; staff and admins use their staff ID.
    const user = await User.findOne(byEmail ? { email: identifier, role: "student" } : { staffId: identifier, role: { $in: ["staff", "admin"] } })
        .select("+password")
        .lean();
    const matches = await comparePassword(req, res, limits, body.password, user?.password || (await dummyHash));
    if (!user || !matches || user.active === false) {
        throw new HttpError(401, "Invalid credentials.", "BAD_CREDENTIALS");
    }

    const update = { lastLoginAt: new Date() };
    if (security.needsRehash(user.password)) update.password = await security.hashPassword(body.password);
    await Promise.all([User.updateOne({ _id: user._id }, { $set: update }), clearAttempts(limits)]);
    if (user.role !== "student") await audit.record(req, "auth.login", { actor: user });
    await signIn(res, user);
});

exports.logout = wrap(async (req, res) => {
    await sessions.destroy(req, res);
    res.json({ message: "Signed out." });
});

exports.forgotPassword = wrap(async (req, res) => {
    const body = parse(z.strictObject({ email }), req.body);
    mailer.assertAvailable();
    const network = await allowMail(req, body.email, "reset");
    // Charged whether or not the account exists, so the limit reveals nothing.
    if (await User.exists({ email: body.email, role: "student", active: { $ne: false } })) await issueCode(body.email, "reset", network);
    res.status(202).json({ message: "If that account exists, a reset code has been emailed.", retryAfterSeconds: RESEND_MS / 1000 });
});

exports.resetPassword = wrap(async (req, res) => {
    const body = parse(z.strictObject({ email, code: otp, password }), req.body);
    checkPassword(body.password, [body.email]);
    await consumeCode(body.email, "reset", body.code);
    const user = await User.findOneAndUpdate(
        { email: body.email, role: "student" },
        { $set: { password: await security.hashPassword(body.password), passwordChangedAt: new Date(), emailVerifiedAt: new Date() } }
    ).lean();
    if (!user) throw new HttpError(400, "That code is invalid or has expired.", "BAD_CODE");
    await Promise.all([sessions.revokeAll(user._id), LoginAttempt.deleteMany({ _id: security.keyedHash(`login:${body.email}`) })]);
    res.json({ message: "Password updated. Please sign in." });
});

exports.changePassword = wrap(async (req, res) => {
    const body = parse(z.strictObject({ currentPassword: password, newPassword: password }), req.body);
    // A borrowed session must not become a way to guess the password.
    const limits = [[security.keyedHash(`change-password:${req.user._id}`), MAX_PER_ACCOUNT_AND_IP]];
    await takeAttempt(limits);
    const user = await User.findById(req.user._id).select("+password").lean();
    if (!(await comparePassword(req, res, limits, body.currentPassword, user.password))) {
        throw new HttpError(400, "Your current password is not correct.", "BAD_CREDENTIALS");
    }
    checkPassword(body.newPassword, [user.email, user.staffId]);
    if (body.newPassword === body.currentPassword) throw new HttpError(400, "Choose a different password.", "WEAK_PASSWORD");
    await User.updateOne(
        { _id: user._id },
        { $set: { password: await security.hashPassword(body.newPassword), mustChangePassword: false, passwordChangedAt: new Date() } }
    );
    await Promise.all([sessions.revokeAll(user._id), clearAttempts(limits)]); // every other device is signed out
    if (user.role !== "student") await audit.record(req, "auth.password_changed");
    await signIn(res, { ...user, mustChangePassword: false });
});
