// Ordering availability and pickup slots, always evaluated in Asia/Kolkata on the server.
// There is deliberately no notion of slot capacity anywhere in this module.
const Settings = require("../models/Settings");
const Slot = require("../models/Slot");
const { clock, istParts, istToUtc, toMinutes } = require("../lib/time");
const { cached, invalidate } = require("../lib/cache");

const CANTEENS = ["MAIN", "SCAS"];

const createSettings = () =>
    Settings.findByIdAndUpdate("GLOBAL", { $setOnInsert: { _id: "GLOBAL" } }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
// Read first: an upsert on every call would rewrite the document for every order.
const loadSettings = async () => (await Settings.findById("GLOBAL").lean()) || createSettings();

const getSettings = () => cached("schedule:settings", loadSettings).then((e) => e.value);
const getSlots = () =>
    cached("schedule:slots", () => Slot.find({}).sort({ minutes: 1, order: 1 }).limit(500).lean()).then((e) => e.value);
const changed = () => invalidate("schedule:");

const applies = (scope, canteen) => !scope || scope === "ALL" || scope === canteen;

const holidayOn = (settings, canteen, date) => (settings.holidays || []).find((h) => h.date === date && applies(h.canteen, canteen));

const closureAt = (settings, canteen, instant) =>
    (settings.closures || []).find((c) => applies(c.canteen, canteen) && new Date(c.from) <= instant && instant < new Date(c.to));

/**
 * Precedence: global CLOSED, then canteen CLOSED, then either switch OPEN,
 * then the automatic schedule (operating day, holiday, closure, window).
 */
function evaluate(settings, canteen, now = clock.now()) {
    const own = settings.canteens?.[canteen] || {};
    const globalMode = settings.overrideMode || "AUTO";
    const mode = own.mode || "AUTO";
    // `code` lets screens tell a pause by staff from an ordinary closed period.
    const closed = (code, reason) => ({ canteen, open: false, forced: false, mode, code, reason, message: own.message || settings.message || null });
    const open = (forced) => ({ canteen, open: true, forced, mode, code: null, reason: null, message: own.message || null });

    if (globalMode === "CLOSED") return closed("SWITCHED_OFF", "Online ordering is switched off.");
    if (mode === "CLOSED") return closed("PAUSED", "This counter is not taking online orders.");
    if (mode === "OPEN" || globalMode === "OPEN") return open(true);

    const { date, day, minutes } = istParts(now);
    if (own.operatingDays && !own.operatingDays.includes(day)) return closed("NOT_OPERATING", "The counter is not operating today.");
    const holiday = holidayOn(settings, canteen, date);
    if (holiday) return closed("HOLIDAY", `Closed today: ${holiday.reason || "holiday"}.`);
    const closure = closureAt(settings, canteen, now);
    if (closure) return closed("TEMPORARY_CLOSURE", `Temporarily closed: ${closure.reason || "please try later"}.`);
    const inWindow = (settings.windows || []).some(
        (w) => applies(w.canteen, canteen) && w.days.includes(day) && minutes >= toMinutes(w.start) && minutes <= toMinutes(w.end)
    );
    return inWindow ? open(false) : closed("OUTSIDE_HOURS", "Ordering is outside the current ordering windows.");
}

const windowsFor = (settings, canteen) =>
    (settings.windows || []).filter((w) => applies(w.canteen, canteen)).map(({ start, end, days, label }) => ({ start, end, days, label }));

const operates = (settings, canteen, day) => {
    const days = settings.canteens?.[canteen]?.operatingDays;
    return !days || days.includes(day);
};

const windowsOn = (settings, canteen, date, day) =>
    operates(settings, canteen, day) && !holidayOn(settings, canteen, date)
        ? (settings.windows || [])
            .filter((w) => applies(w.canteen, canteen) && w.days.includes(day))
            .sort((a, b) => toMinutes(a.start) - toMinutes(b.start))
        : [];

/**
 * What a customer needs to know about timing: today's windows, when the current
 * one ends, and when the schedule next opens. A manual switch has no known end,
 * so no next opening is promised while one is set to Closed or Open.
 */
function hours(settings, canteen, now = clock.now()) {
    const { date, day, minutes } = istParts(now);
    const state = evaluate(settings, canteen, now);
    const today = windowsOn(settings, canteen, date, day).map(({ start, end, label }) => ({ start, end, label: label || "" }));
    const current = state.open && !state.forced ? today.find((w) => minutes >= toMinutes(w.start) && minutes <= toMinutes(w.end)) : null;
    const manual = state.forced || state.code === "SWITCHED_OFF" || state.code === "PAUSED";
    return { today, current: current || null, nextOpening: state.open || manual ? null : nextOpening(settings, canteen, now) };
}

function nextOpening(settings, canteen, now) {
    for (let ahead = 0; ahead < 14; ahead += 1) {
        const { date, day } = istParts(new Date(now.getTime() + ahead * 24 * 60 * 60 * 1000));
        for (const window of windowsOn(settings, canteen, date, day)) {
            const end = istToUtc(date, toMinutes(window.end));
            let at = new Date(Math.max(istToUtc(date, toMinutes(window.start)), now));
            // A temporary closure pushes the opening to its end, if the window lasts that long.
            for (let closure = closureAt(settings, canteen, at); closure && at <= end; closure = closureAt(settings, canteen, at)) at = new Date(closure.to);
            if (at <= end && at >= now) {
                const when = istParts(at);
                return { date: when.date, time: `${String(Math.floor(when.minutes / 60)).padStart(2, "0")}:${String(when.minutes % 60).padStart(2, "0")}`, today: when.date === istParts(now).date };
            }
        }
    }
    return null;
}

/** Today's slots for a canteen that are active and still in the future. */
function availableSlots(settings, slots, canteen, now = clock.now()) {
    const { date, day } = istParts(now);
    const { forced } = evaluate(settings, canteen, now);
    if (!forced) {
        if (holidayOn(settings, canteen, date)) return [];
        const days = settings.canteens?.[canteen]?.operatingDays;
        if (days && !days.includes(day)) return [];
    }
    const seen = new Set();
    return slots
        .filter((s) => s.active && Number.isInteger(s.minutes) && applies(s.canteen, canteen) && (s.days || []).includes(day))
        .map((s) => ({ _id: String(s._id), time: s.time, minutes: s.minutes, canteen: s.canteen, pickupDate: date, pickupAt: istToUtc(date, s.minutes) }))
        .filter((s) => s.pickupAt > now && (forced || !closureAt(settings, canteen, s.pickupAt)))
        .filter((s) => !seen.has(s.minutes) && seen.add(s.minutes));
}

module.exports = { CANTEENS, loadSettings, getSettings, getSlots, changed, evaluate, hours, windowsFor, availableSlots };
