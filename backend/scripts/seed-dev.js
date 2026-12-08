// Development data only: `npm run seed:dev`. Never runs in production and never
// touches a collection that already has documents.
const fs = require("node:fs");
const path = require("node:path");
const { connect, isLocal, main } = require("./lib");
const MenuItem = require("../src/models/MenuItem");
const Slot = require("../src/models/Slot");
const { DEFAULT_SLOT_TIMES } = require("../src/config/defaults");
const { toMinutes, minutesToLabel } = require("../src/lib/time");

// [name, rupees, category, image file, description, MAIN, SCAS]
const MENU = [
    ["Veg Fried Rice", 80, "veg", "Veg fried rice", "Wok-tossed rice with vegetables and classic canteen flavour.", true, false],
    ["Plain Dosa", 30, "veg", "Plain dosa", "Golden crisp dosa served with chutney and sambar.", true, false],
    ["Podi Dosa", 40, "veg", "podi dosa", "Crispy dosa topped with spicy podi and ghee.", true, false],
    ["Poori", 35, "veg", "poori", "Soft puffed pooris served with hot potato masala.", true, false],
    ["Parotta", 20, "veg", "parotta", "Layered flaky parotta served with delicious curry.", true, false],
    ["Chicken Fried Rice", 130, "nonveg", "Chicken fried rice", "Wok fried rice with chicken pieces and spices.", true, false],
    ["Chicken Biryani", 150, "nonveg", "Chicken Biriyani", "Aromatic biryani cooked with chicken and traditional spices.", true, false],
    ["Chicken Noodles", 120, "nonveg", "Chicken noodles", "Stir-fried noodles with chicken and vegetables.", true, false],
    ["Samosa", 15, "snacks", "Samosa", "Crispy golden samosa filled with spicy potato masala.", false, true],
    ["Bhelpuri", 25, "snacks", "Bhelpuri", "Tangy street-style bhelpuri with chutneys and sev.", false, true],
    ["Pani Poori", 30, "snacks", "Pani poori", "Crunchy pani poori served with spicy mint water.", false, true],
    ["Masala Channa", 30, "snacks", "Masala channa", "Spiced chickpeas snack full of flavour.", false, true],
    ["Dahi Puri", 35, "snacks", "dahi puri", "Puris filled with yogurt, chutneys, and sev.", false, true],
    ["Tea", 12, "drinks", "Tea", "Hot strong campus tea for quick refreshment.", true, true],
    ["Coffee", 15, "drinks", "Coffee", "Bold South Indian filter coffee.", true, true],
    ["Lemon Juice", 20, "drinks", "lemon juice", "Fresh lemon juice for a cool break.", true, true],
    ["Orange Juice", 25, "drinks", "orange juice", "Refreshing freshly squeezed orange juice.", true, true],
    ["Watermelon Juice", 25, "drinks", "Water melon juice", "Cool watermelon juice perfect for hot days.", true, true],
    ["Rose Milk", 25, "drinks", "Rose milk", "Sweet chilled rose milk drink.", true, true],
];

// Photographs are optional. An item points at one only if the file is present,
// so a copy of the project without them shows the neutral placeholder.
const PHOTOS = path.join(__dirname, "../../frontend/public/menu");
const photo = (file) => (fs.existsSync(path.join(PHOTOS, `${file}.png`)) ? `/menu/${file}.png` : "");

async function seed() {
    if (!(await MenuItem.estimatedDocumentCount())) {
        await MenuItem.insertMany(MENU.map(([name, price, category, file, description, MAIN, SCAS]) => ({
            name, price, pricePaise: price * 100, category, description, image: photo(file), availableAt: { MAIN, SCAS },
        })));
        console.log(`Seeded ${MENU.length} menu items.`);
    }
    if (!(await Slot.estimatedDocumentCount())) {
        await Slot.insertMany(DEFAULT_SLOT_TIMES.map((t) => ({ time: minutesToLabel(toMinutes(t)), minutes: toMinutes(t), order: toMinutes(t) })));
        console.log(`Seeded ${DEFAULT_SLOT_TIMES.length} pickup slots.`);
    }
}

module.exports = seed;

if (require.main === module) {
    main(async () => {
        if (process.env.NODE_ENV === "production") throw new Error("Refusing to seed in production.");
        if (!isLocal(process.env.MONGO_URI) && !process.argv.includes("--allow-remote")) {
            throw new Error("MONGO_URI is not local. Pass --allow-remote only for a disposable development database.");
        }
        await connect();
        await seed();
    });
}
