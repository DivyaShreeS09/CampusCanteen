const mongoose = require("mongoose");

const schema = new mongoose.Schema({
    email: { type: String, required: true },
    purpose: { type: String, enum: ["register", "reset"], required: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    network: String, // whose unused-code allowance to give back
    sentAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
});

schema.index({ email: 1, purpose: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("OneTimeCode", schema);
