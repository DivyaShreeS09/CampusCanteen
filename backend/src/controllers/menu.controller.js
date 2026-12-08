const MenuItem = require("../models/MenuItem");
const audit = require("../services/audit");
const insights = require("../services/insights");
const { GROUPS, DIETS, groupOf, suggestGroup, dietOf } = require("../services/categorize");
const { assertCanteen } = require("../middleware/auth.middleware");
const { HttpError, wrap, parse, z, canteen, idParam } = require("../lib/http");
const { cached, invalidate, sendPublic } = require("../lib/cache");

const pricePaiseOf = (item) => item.pricePaise ?? Math.round(item.price * 100);

const price = z.number().min(1, "Price must be at least ₹1").max(100000)
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "Use at most two decimal places");
// Same-site paths or https URLs only: never javascript:, data: or protocol-relative.
const image = z.string().max(500).regex(/^$|^\/(?![/\\])|^https:\/\//, "Use a /path or an https:// URL");
const fields = {
    name: z.string().trim().min(1).max(80),
    price,
    category: z.enum(["veg", "nonveg", "snacks", "drinks"]),
    description: z.string().trim().max(300),
    image,
    group: z.enum(GROUPS).nullable(),
    diet: z.enum(DIETS),
};

const publicView = (item, at, tag) => ({
    _id: String(item._id),
    name: item.name,
    description: item.description || "",
    category: item.category,
    diet: dietOf(item),
    group: groupOf(item),
    tag,
    image: item.image || "",
    pricePaise: pricePaiseOf(item),
    price: pricePaiseOf(item) / 100,
    available: true,
    soldOut: typeof item.stock?.[at] === "number" && item.stock[at] <= 0,
});

const staffView = (item) => ({
    _id: String(item._id),
    name: item.name,
    description: item.description || "",
    category: item.category,
    diet: dietOf(item),
    group: item.group || null,
    suggestedGroup: suggestGroup(item),
    image: item.image || "",
    pricePaise: pricePaiseOf(item),
    price: pricePaiseOf(item) / 100,
    available: item.available !== false,
    archived: Boolean(item.archived),
    availableAt: { MAIN: item.availableAt?.MAIN !== false, SCAS: item.availableAt?.SCAS !== false },
    stock: { MAIN: item.stock?.MAIN ?? null, SCAS: item.stock?.SCAS ?? null },
});

const changed = async (req, action, item, meta) => {
    invalidate("menu:");
    await audit.record(req, action, { target: item.name, meta });
};

// GET /api/menu?canteen=MAIN|SCAS — public, cached, invalidated by every staff change
exports.getMenu = wrap(async (req, res) => {
    const query = parse(z.strictObject({ canteen }), req.query);
    const entry = await cached(`menu:${query.canteen}`, async () => {
        const items = await MenuItem.find({ available: true, archived: { $ne: true }, [`availableAt.${query.canteen}`]: { $ne: false } })
            .sort({ category: 1, name: 1 })
            .limit(500)
            .lean();
        const tagOf = await insights.tagger(query.canteen, items);
        return items.map((i) => publicView(i, query.canteen, tagOf(i)));
    });
    sendPublic(req, res, entry);
});

exports.getAllMenuAdmin = wrap(async (req, res) => {
    const query = parse(z.strictObject({ archived: z.enum(["true", "false"]).default("false") }), req.query);
    const items = await MenuItem.find({ archived: query.archived === "true" ? true : { $ne: true } }).sort({ category: 1, name: 1 }).limit(1000).lean();
    res.json(items.map(staffView));
});

// GET /api/menu/suggest — what "Automatic" would choose for what staff are typing
exports.suggestSection = wrap(async (req, res) => {
    const query = parse(z.strictObject({ name: fields.name.or(z.literal("")), description: fields.description.default(""), category: fields.category.optional() }), req.query);
    res.json({ group: suggestGroup(query) });
});

// Name, price, category, diet and archive state are shared by both canteens.
exports.createMenuItem = wrap(async (req, res) => {
    const body = parse(z.strictObject({
        ...fields,
        category: fields.category.optional(),
        diet: fields.diet.optional(),
        description: fields.description.default(""),
        image: fields.image.default(""),
        group: fields.group.default(null),
        availableAt: z.strictObject({ MAIN: z.boolean(), SCAS: z.boolean() }).default({ MAIN: true, SCAS: true }),
    }).refine((b) => b.category || b.diet, { message: "Choose Veg or Non-veg.", path: ["diet"] }), req.body);
    assertCanteen(req.user, "ALL");
    const item = await MenuItem.create({ ...body, category: body.category || body.diet, pricePaise: Math.round(body.price * 100), canteen: "BOTH" });
    await changed(req, "menu.created", item, { price: body.price });
    res.status(201).json(staffView(item.toObject()));
});

exports.updateMenuItem = wrap(async (req, res) => {
    const body = parse(z.strictObject(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()]))), req.body);
    if (!Object.keys(body).length) throw new HttpError(400, "No changes provided.", "VALIDATION_ERROR");
    assertCanteen(req.user, "ALL");
    const id = idParam(req);
    const update = { ...body, ...(body.price !== undefined ? { pricePaise: Math.round(body.price * 100) } : {}) };
    // The two diet records must never disagree.
    if (body.category && !body.diet) update.diet = DIETS.includes(body.category) ? body.category : null;
    if (body.diet && !body.category) await MenuItem.updateOne({ _id: id, category: { $in: DIETS } }, { $set: { category: body.diet } });
    const item = await MenuItem.findByIdAndUpdate(id, { $set: update }, { new: true, runValidators: true }).lean();
    if (!item) throw new HttpError(404, "Menu item not found.", "NOT_FOUND");
    await changed(req, "menu.updated", item, body);
    res.json(staffView(item));
});

async function setField(req, res, update, action, meta) {
    const item = await MenuItem.findByIdAndUpdate(idParam(req), { $set: update }, { new: true, runValidators: true }).lean();
    if (!item) throw new HttpError(404, "Menu item not found.", "NOT_FOUND");
    await changed(req, action, item, meta);
    res.json(staffView(item));
}

exports.toggleAvailability = wrap(async (req, res) => {
    const body = parse(z.strictObject({ canteen: z.enum(["MAIN", "SCAS", "ALL"]), available: z.boolean() }), req.body);
    assertCanteen(req.user, body.canteen);
    const update = body.canteen === "ALL" ? { available: body.available } : { [`availableAt.${body.canteen}`]: body.available };
    await setField(req, res, update, "menu.availability", body);
});

exports.setStock = wrap(async (req, res) => {
    const body = parse(z.strictObject({ canteen, stock: z.number().int().min(0).max(100000).nullable() }), req.body);
    assertCanteen(req.user, body.canteen);
    await setField(req, res, { [`stock.${body.canteen}`]: body.stock }, "menu.stock", body);
});

exports.setArchived = wrap(async (req, res) => {
    const body = parse(z.strictObject({ archived: z.boolean() }), req.body);
    assertCanteen(req.user, "ALL");
    await setField(req, res, { archived: body.archived }, body.archived ? "menu.archived" : "menu.restored", body);
});
