const mongoose = require("mongoose");
const { GROUPS, DIETS } = require("../services/categorize");

const menuItemSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    // Authoritative price in integer paise. `price` (rupees) is kept in step for rollback.
    pricePaise: { type: Number, min: 0, validate: { validator: Number.isInteger, message: "pricePaise must be an integer" } },
    price: { type: Number, required: true, min: 0 },
    // The older classification, which mixes diet and kind. Still written so that
    // earlier records and an earlier release read correctly.
    category: { type: String, enum: ["veg", "nonveg", "snacks", "drinks"], required: true },
    image: { type: String },
    // Menu section chosen by staff. null = suggested from the name (services/categorize).
    group: { type: String, enum: [...GROUPS, null], default: null },
    // Recorded by staff. null = take it from `category` if that says veg or non-veg.
    diet: { type: String, enum: [...DIETS, null], default: null },
    // Master availability switch — when false, item is hidden everywhere
    available: { type: Boolean, default: true },
    archived: { type: Boolean, default: false },
    canteen: { type: String, enum: ["MAIN", "SCAS", "BOTH"], default: "BOTH" },
    availableAt: {
        MAIN: { type: Boolean, default: true },
        SCAS: { type: Boolean, default: true },
    },
    // Optional real food stock per canteen. null = not tracked.
    stock: {
        MAIN: { type: Number, default: null, min: 0 },
        SCAS: { type: Number, default: null, min: 0 },
    },
}, { timestamps: true });

menuItemSchema.index({ archived: 1, category: 1, name: 1 });

module.exports = mongoose.model("MenuItem", menuItemSchema);
