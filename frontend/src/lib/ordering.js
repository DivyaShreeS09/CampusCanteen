// Turns the server's ordering state into what customers read. The server decides
// whether ordering is open; nothing here recalculates it.
const PAUSED = new Set(["SWITCHED_OFF", "PAUSED", "TEMPORARY_CLOSURE"]);

/** "13:15" -> "1:15 PM". Server times are already in the business time zone. */
export function clockLabel(hhmm) {
  const [hours, minutes] = String(hhmm).split(":").map(Number);
  return `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}

export const rangeLabel = (window) => `${clockLabel(window.start)} – ${clockLabel(window.end)}`;

const dayName = new Intl.DateTimeFormat("en-IN", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" });

export function openingLabel(next) {
  if (!next) return null;
  return next.today ? `Today at ${clockLabel(next.time)}` : `${dayName.format(new Date(`${next.date}T00:00:00Z`))} at ${clockLabel(next.time)}`;
}

/** `state` is one counter's entry from /api/settings/ordering-status, or undefined. */
export function describeOrdering(state) {
  if (!state) return { tone: "unknown", title: "Status unavailable", note: "We could not check whether ordering is open." };
  const hours = state.today?.length ? [...new Set(state.today.map(rangeLabel))] : [];
  const base = {
    hours,
    window: state.current ? { range: rangeLabel(state.current), label: state.current.label } : null,
    nextOpening: openingLabel(state.nextOpening),
    message: state.message || "",
  };
  if (state.open) return { ...base, tone: "open", title: "Ordering Open", note: state.forced ? "Opened by the counter staff." : "" };
  if (PAUSED.has(state.code)) return { ...base, tone: "paused", title: "Ordering Temporarily Paused", note: state.reason };
  return { ...base, tone: "closed", title: "Ordering Closed", note: state.reason };
}
