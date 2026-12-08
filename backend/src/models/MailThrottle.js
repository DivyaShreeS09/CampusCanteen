const mongoose = require("mongoose");

// One row per (purpose, address) hash: resend cooldown and a daily cap.
const schema = new mongoose.Schema({
    _id: String,
    count: Number,
    lastAt: Date,
    expiresAt: Date,
}, { versionKey: false });

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("MailThrottle", schema);
