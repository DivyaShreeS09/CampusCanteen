const mongoose = require("mongoose");

const PERMISSIONS = ["orders:manage", "menu:manage", "ordering:control", "schedule:manage", "refunds:issue"];

const userSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    // Students sign in with email; staff and admins sign in with staffId.
    email: { type: String, lowercase: true, trim: true },
    staffId: { type: String, uppercase: true, trim: true },
    password: { type: String, required: true, select: false }, // password hash
    role: { type: String, enum: ["student", "staff", "admin"], default: "student" },
    active: { type: Boolean, default: true },
    mustChangePassword: { type: Boolean, default: false },
    canteens: { type: [{ type: String, enum: ["MAIN", "SCAS"] }], default: undefined },
    permissions: { type: [{ type: String, enum: PERMISSIONS }], default: undefined },
    emailVerifiedAt: { type: Date },
    passwordChangedAt: { type: Date },
    lastLoginAt: { type: Date },
}, { timestamps: true });

// { $gt: "" } rather than { $type: "string" }: the planner can use it for sign-in.
userSchema.index({ email: 1 }, { unique: true, name: "email_unique", partialFilterExpression: { email: { $gt: "" } } });
userSchema.index({ staffId: 1 }, { unique: true, name: "staffId_unique", partialFilterExpression: { staffId: { $gt: "" } } });
userSchema.index({ role: 1, createdAt: -1 });

userSchema.statics.PERMISSIONS = PERMISSIONS;

module.exports = mongoose.model("User", userSchema);
