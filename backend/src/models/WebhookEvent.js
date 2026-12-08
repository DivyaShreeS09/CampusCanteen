const mongoose = require("mongoose");

const schema = new mongoose.Schema({
    _id: String, // x-razorpay-event-id, or a hash of the raw body
    event: String,
    processedAt: Date,
}, { versionKey: false });

// Razorpay retries for 24 hours; 30 days is a generous de-duplication horizon.
schema.index({ processedAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

module.exports = mongoose.model("WebhookEvent", schema);
