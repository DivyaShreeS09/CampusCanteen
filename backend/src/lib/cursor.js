// Keyset pagination on (createdAt desc, _id desc): stable under concurrent inserts and updates.
const mongoose = require("mongoose");
const { HttpError } = require("./http");

const encode = (doc, field = "createdAt") => Buffer.from(`${new Date(doc[field]).getTime()}_${doc._id}`).toString("base64url");

function decode(cursor) {
    const [ms, id] = Buffer.from(String(cursor), "base64url").toString("utf8").split("_");
    if (!/^\d+$/.test(ms || "") || !/^[a-f0-9]{24}$/i.test(id || "")) throw new HttpError(400, "Invalid cursor", "VALIDATION_ERROR");
    return { at: new Date(Number(ms)), id: new mongoose.Types.ObjectId(id) };
}

function after(cursor, field = "createdAt") {
    if (!cursor) return {};
    const { at, id } = decode(cursor);
    return { $or: [{ [field]: { $lt: at } }, { [field]: at, _id: { $lt: id } }] };
}

/** `query` must already be filtered; fetches one extra row to learn whether more exist. */
async function page(query, limit, field = "createdAt") {
    const rows = await query.sort({ [field]: -1, _id: -1 }).limit(limit + 1).maxTimeMS(5000).lean();
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? encode(items[items.length - 1], field) : null };
}

module.exports = { encode, decode, after, page };
