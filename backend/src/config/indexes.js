// Production runs with autoIndex off, so indexes exist only if the migration made
// them. Without them duplicate orders are no longer refused and lookups scan whole
// collections, silently. The server checks at startup; the migration creates them.
const fs = require("fs");
const path = require("path");

const directory = path.join(__dirname, "..", "models");

/** Every model, so that no list has to be kept in step by hand. */
const models = () => fs.readdirSync(directory).filter((f) => f.endsWith(".js")).map((f) => require(path.join(directory, f)));

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const matches = (existing, options) =>
    Boolean(existing.unique) === Boolean(options.unique)
    && existing.expireAfterSeconds === options.expireAfterSeconds
    && same(existing.partialFilterExpression, options.partialFilterExpression);

/** Each declared index that is absent, or present with different options. */
async function indexProblems() {
    const found = await Promise.all(models().map(async (model) => {
        const existing = await model.collection.indexes().catch((err) => {
            if (err.codeName === "NamespaceNotFound") return [];
            throw err;
        });
        return model.schema.indexes().flatMap(([key, options]) => {
            const current = existing.find((i) => same(Object.entries(i.key), Object.entries(key)));
            if (current && matches(current, options)) return [];
            return [{ model, collection: model.collection.name, key, outdated: current?.name || null }];
        });
    }));
    return found.flat();
}

module.exports = { models, indexProblems };
