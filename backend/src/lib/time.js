// Asia/Kolkata helpers. IST is a fixed UTC+05:30 offset with no daylight saving.
const IST_OFFSET_MS = 330 * 60 * 1000;

const clock = { now: () => new Date() };

function istParts(date = clock.now()) {
    const shifted = new Date(date.getTime() + IST_OFFSET_MS);
    return {
        date: shifted.toISOString().slice(0, 10),
        minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
        day: shifted.getUTCDay(), // 0 = Sunday
    };
}

/** UTC instant for an IST calendar date and minutes after midnight. */
function istToUtc(dateString, minutes) {
    const [y, m, d] = dateString.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d) + minutes * 60000 - IST_OFFSET_MS);
}

const toMinutes = (hhmm) => {
    const [h, m] = hhmm.split(":").map(Number);
    return h * 60 + m;
};

/** 795 -> "01:15 PM" (the label format existing slots and orders already use). */
function minutesToLabel(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return `${String(h % 12 || 12).padStart(2, "0")}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

function labelToMinutes(label) {
    const match = /^\s*(\d{1,2}):(\d{2})\s*(AM|PM)?\s*$/i.exec(label || "");
    if (!match) return null;
    let h = Number(match[1]);
    const m = Number(match[2]);
    if (match[3]) h = (h % 12) + (match[3].toUpperCase() === "PM" ? 12 : 0);
    return h < 24 && m < 60 ? h * 60 + m : null;
}

module.exports = { clock, istParts, istToUtc, toMinutes, minutesToLabel, labelToMinutes };
