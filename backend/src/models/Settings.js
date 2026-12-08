const mongoose = require("mongoose");
const { DEFAULT_WINDOWS } = require("../config/defaults");

const MODE = { type: String, enum: ["AUTO", "CLOSED", "OPEN"], default: "AUTO" };
const SCOPE = { type: String, enum: ["ALL", "MAIN", "SCAS"], default: "ALL" };
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

const canteenSchema = new mongoose.Schema({
    mode: MODE,
    message: { type: String, default: "" },
    operatingDays: { type: [Number], default: ALL_DAYS },
}, { _id: false });

// Singleton document (_id "GLOBAL"). `overrideMode` is the global switch:
// AUTO follows the schedule, CLOSED and OPEN force the state.
const settingsSchema = new mongoose.Schema({
    _id: { type: String, default: "GLOBAL" },
    overrideMode: MODE,
    message: { type: String, default: "" },
    canteens: {
        MAIN: { type: canteenSchema, default: () => ({}) },
        SCAS: { type: canteenSchema, default: () => ({}) },
    },
    windows: {
        type: [{ _id: false, canteen: SCOPE, days: { type: [Number], default: ALL_DAYS }, start: String, end: String, label: String }],
        default: () => DEFAULT_WINDOWS,
    },
    holidays: [{ _id: false, date: String, canteen: SCOPE, reason: String }],
    closures: [{ _id: false, from: Date, to: Date, canteen: SCOPE, reason: String }],
    // Informational service timings shown to customers; never used to restrict anyone.
    scheduleInfo: {
        type: [{ _id: false, group: String, breakTime: String, lunchTime: String }],
        default: () => [],
    },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
}, { timestamps: true });

module.exports = mongoose.model("Settings", settingsSchema);
