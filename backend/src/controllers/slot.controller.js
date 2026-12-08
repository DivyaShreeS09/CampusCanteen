const Slot = require("../models/Slot");
const schedule = require("../services/schedule");
const audit = require("../services/audit");
const { assertCanteen } = require("../middleware/auth.middleware");
const { HttpError, wrap, parse, z, canteen, idParam } = require("../lib/http");
const { toMinutes, minutesToLabel } = require("../lib/time");

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:mm");
const days = z.array(z.number().int().min(0).max(6)).min(1).transform((v) => [...new Set(v)].sort());
const scope = z.enum(["ALL", "MAIN", "SCAS"]);

const adminView = (s) => ({ _id: String(s._id), time: s.time, minutes: s.minutes ?? null, canteen: s.canteen || "ALL", days: s.days, active: s.active });

// GET /api/slots?canteen=MAIN — public: today's upcoming slots (no capacity concept)
exports.getSlots = wrap(async (req, res) => {
    const query = parse(z.strictObject({ canteen }), req.query);
    const [settings, slots] = await Promise.all([schedule.getSettings(), schedule.getSlots()]);
    res.set("Cache-Control", "public, max-age=0, must-revalidate");
    res.json(schedule.availableSlots(settings, slots, query.canteen).map(({ _id, time, pickupDate, pickupAt }) => ({ _id, time, pickupDate, pickupAt })));
});

exports.listAll = wrap(async (req, res) => {
    const slots = await Slot.find({}).sort({ minutes: 1 }).limit(500).lean();
    res.json(slots.map(adminView));
});

async function save(req, res, action, work) {
    try {
        const slot = await work();
        schedule.changed();
        await audit.record(req, action, { target: slot.time, meta: { canteen: slot.canteen, active: slot.active } });
        res.status(action === "slot.created" ? 201 : 200).json(adminView(slot));
    } catch (err) {
        if (err.code === 11000) throw new HttpError(409, "A slot at that time already exists for this counter.", "DUPLICATE");
        throw err;
    }
}

exports.create = wrap(async (req, res) => {
    const body = parse(z.strictObject({ time: hhmm, canteen: scope.default("ALL"), days: days.default([0, 1, 2, 3, 4, 5, 6]), active: z.boolean().default(true) }), req.body);
    assertCanteen(req.user, body.canteen);
    const minutes = toMinutes(body.time);
    await save(req, res, "slot.created", async () => (await Slot.create({ ...body, minutes, time: minutesToLabel(minutes), order: minutes })).toObject());
});

async function existing(req) {
    const slot = await Slot.findById(idParam(req)).lean();
    if (!slot) throw new HttpError(404, "Slot not found.", "NOT_FOUND");
    assertCanteen(req.user, slot.canteen || "ALL");
    return slot;
}

exports.update = wrap(async (req, res) => {
    const body = parse(z.strictObject({ time: hhmm.optional(), days: days.optional(), active: z.boolean().optional() }), req.body);
    const slot = await existing(req);
    const set = { ...body };
    if (body.time) {
        const minutes = toMinutes(body.time);
        Object.assign(set, { minutes, time: minutesToLabel(minutes), order: minutes });
    }
    await save(req, res, "slot.updated", () => Slot.findByIdAndUpdate(slot._id, { $set: set }, { new: true, runValidators: true }).lean());
});

// Orders keep their own copy of the slot time, so removing a slot loses no history.
exports.remove = wrap(async (req, res) => {
    const slot = await existing(req);
    await Slot.deleteOne({ _id: slot._id });
    schedule.changed();
    await audit.record(req, "slot.deleted", { target: slot.time });
    res.status(204).end();
});
