const mongoose = require("mongoose");

// A recurring pickup time. Deliberately has no capacity of any kind.
const schema = new mongoose.Schema({
    time: { type: String, required: true }, // display label, e.g. "11:15 AM"
    minutes: { type: Number, min: 0, max: 1439 }, // IST minutes after midnight
    canteen: { type: String, enum: ["ALL", "MAIN", "SCAS"], default: "ALL" },
    days: { type: [Number], default: [0, 1, 2, 3, 4, 5, 6] },
    active: { type: Boolean, default: true },
    order: { type: Number, default: 0 },
});

schema.index({ canteen: 1, minutes: 1 }, { unique: true, partialFilterExpression: { minutes: { $type: "number" } } });

module.exports = mongoose.model("Slot", schema);
