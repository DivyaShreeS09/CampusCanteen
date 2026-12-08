const Settings = require("../models/Settings");
const schedule = require("../services/schedule");
const audit = require("../services/audit");
const { assertCanteen, canteensOf } = require("../middleware/auth.middleware");
const { HttpError, wrap, parse, z } = require("../lib/http");
const { clock, toMinutes } = require("../lib/time");

const mode = z.enum(["AUTO", "CLOSED", "OPEN"]);
const scope = z.enum(["ALL", "MAIN", "SCAS"]);
const message = z.string().trim().max(200);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:mm");
const days = z.array(z.number().int().min(0).max(6)).transform((v) => [...new Set(v)].sort());
const text = z.string().trim().max(120);

function statusPayload(settings) {
    const now = clock.now();
    const canteens = Object.fromEntries(
        schedule.CANTEENS.map((c) => [c, { ...schedule.evaluate(settings, c, now), ...schedule.hours(settings, c, now), windows: schedule.windowsFor(settings, c) }])
    );
    return {
        open: schedule.CANTEENS.some((c) => canteens[c].open),
        overrideMode: settings.overrideMode,
        message: settings.message || null,
        canteens,
        scheduleInfo: settings.scheduleInfo || [],
        serverTime: now,
        timeZone: "Asia/Kolkata",
    };
}

const adminPayload = (settings) => ({
    ...statusPayload(settings),
    schedule: {
        windows: settings.windows,
        operatingDays: Object.fromEntries(schedule.CANTEENS.map((c) => [c, settings.canteens?.[c]?.operatingDays ?? [0, 1, 2, 3, 4, 5, 6]])),
        holidays: settings.holidays || [],
        closures: settings.closures || [],
        scheduleInfo: settings.scheduleInfo || [],
    },
});

// GET /api/settings/ordering-status — public
exports.getOrderingStatus = wrap(async (req, res) => {
    const settings = await schedule.getSettings();
    res.set("Cache-Control", "public, max-age=0, must-revalidate");
    res.json(statusPayload(settings));
});

exports.getStaffSettings = wrap(async (req, res) => {
    res.json(adminPayload(await schedule.loadSettings()));
});

async function write(req, action, set, meta) {
    await schedule.loadSettings(); // ensure the singleton exists
    const settings = await Settings.findByIdAndUpdate("GLOBAL", { $set: { ...set, updatedBy: req.user._id } }, { new: true, runValidators: true }).lean();
    schedule.changed();
    await audit.record(req, action, { meta });
    return settings;
}

// PUT /api/staff/settings/ordering — the global and per-canteen switches
exports.setOrderingStatus = wrap(async (req, res) => {
    const change = z.strictObject({ mode: mode.optional(), message: message.optional() });
    const body = parse(z.strictObject({ global: change.optional(), canteens: z.strictObject({ MAIN: change.optional(), SCAS: change.optional() }).optional() }), req.body);
    const set = {};
    if (body.global) {
        assertCanteen(req.user, "ALL");
        if (body.global.mode) set.overrideMode = body.global.mode;
        if (body.global.message !== undefined) set.message = body.global.message;
    }
    for (const [name, value] of Object.entries(body.canteens || {})) {
        assertCanteen(req.user, name);
        for (const [key, v] of Object.entries(value || {})) set[`canteens.${name}.${key}`] = v;
    }
    if (!Object.keys(set).length) throw new HttpError(400, "No changes provided.", "VALIDATION_ERROR");
    res.json(adminPayload(await write(req, "ordering.switched", set, body)));
});

const windowSchema = z.strictObject({ canteen: scope, days: days.default([0, 1, 2, 3, 4, 5, 6]), start: hhmm, end: hhmm, label: text.default("") })
    .refine((w) => toMinutes(w.start) < toMinutes(w.end), "A window must end after it starts");
const holidaySchema = z.strictObject({ date: z.iso.date(), canteen: scope, reason: text.default("") });
const closureSchema = z.strictObject({ from: z.coerce.date(), to: z.coerce.date(), canteen: scope, reason: text.default("") })
    .refine((c) => c.from < c.to, "A closure must end after it starts");

/**
 * Someone assigned to one canteen may only replace that canteen's entries;
 * shared ("ALL") entries and the other canteen's stay untouched.
 */
function mergeScoped(user, current, next) {
    const mine = canteensOf(user);
    if (mine.length === 2) return next;
    for (const entry of next) assertCanteen(user, entry.canteen);
    return [...current.filter((e) => !mine.includes(e.canteen)), ...next];
}

// PUT /api/staff/settings/schedule — each provided list replaces the stored one
exports.setSchedule = wrap(async (req, res) => {
    const body = parse(z.strictObject({
        windows: z.array(windowSchema).max(100).optional(),
        holidays: z.array(holidaySchema).max(200).optional(),
        closures: z.array(closureSchema).max(100).optional(),
        operatingDays: z.strictObject({ MAIN: days.optional(), SCAS: days.optional() }).optional(),
        scheduleInfo: z.array(z.strictObject({ group: text, breakTime: text, lunchTime: text })).max(10).optional(),
    }), req.body);
    const current = await schedule.loadSettings();
    const set = {};
    for (const key of ["windows", "holidays", "closures"]) {
        if (body[key]) set[key] = mergeScoped(req.user, current[key] || [], body[key]);
    }
    for (const [name, value] of Object.entries(body.operatingDays || {})) {
        assertCanteen(req.user, name);
        set[`canteens.${name}.operatingDays`] = value;
    }
    if (body.scheduleInfo) {
        assertCanteen(req.user, "ALL");
        set.scheduleInfo = body.scheduleInfo;
    }
    if (!Object.keys(set).length) throw new HttpError(400, "No changes provided.", "VALIDATION_ERROR");
    res.json(adminPayload(await write(req, "schedule.updated", set, { fields: Object.keys(set) })));
});
