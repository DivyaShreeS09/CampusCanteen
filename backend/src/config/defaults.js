// Initial values only — every one of these is editable by authorised staff.
const DEFAULT_WINDOWS = [
    { canteen: "ALL", start: "08:15", end: "08:45", label: "Morning" },
    { canteen: "ALL", start: "11:00", end: "12:15", label: "Break / early lunch" },
    { canteen: "ALL", start: "13:15", end: "14:15", label: "Lunch" },
];

// The break timings of the original installation, kept only so that migrating its
// data preserves them. New installations start with none.
const DEFAULT_SCHEDULE_INFO = [
    { group: "First and fourth years", breakTime: "11:00 AM – 11:15 AM", lunchTime: "1:15 PM – 2:15 PM" },
    { group: "Second and third years", breakTime: "11:00 AM – 11:15 AM", lunchTime: "11:15 AM – 12:15 PM" },
];

// The windows the application used before they became configurable.
const LEGACY_WINDOWS = [
    { canteen: "ALL", start: "08:15", end: "08:45", label: "Morning" },
    { canteen: "ALL", start: "11:00", end: "12:00", label: "Mid-day" },
    { canteen: "ALL", start: "13:15", end: "13:45", label: "Afternoon" },
];

const DEFAULT_SLOT_TIMES = [
    "08:15", "08:30", "08:45",
    "11:00", "11:15", "11:30", "11:45", "12:00", "12:15",
    "13:15", "13:30", "13:45", "14:00", "14:15",
];

module.exports = { DEFAULT_WINDOWS, DEFAULT_SCHEDULE_INFO, LEGACY_WINDOWS, DEFAULT_SLOT_TIMES };
