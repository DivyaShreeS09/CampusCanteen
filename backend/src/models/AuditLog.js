const mongoose = require("mongoose");

const schema = new mongoose.Schema({
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    actorName: String,
    actorRole: String,
    action: { type: String, required: true },
    target: String,
    canteen: String,
    meta: mongoose.Schema.Types.Mixed,
    ip: String,
}, { timestamps: { createdAt: true, updatedAt: false }, versionKey: false });

schema.index({ createdAt: -1, _id: -1 });
schema.index({ actor: 1, createdAt: -1, _id: -1 });

module.exports = mongoose.model("AuditLog", schema);
