// Suggests the menu section an item belongs to, from its name, so staff do not
// have to classify anything. Staff may override it per item.
//
// Diet is a separate matter and is never guessed from a name: it is only what
// staff recorded, in `diet` or in the older `category` field.
const GROUPS = ["meals", "biryani", "south-indian", "noodles", "snacks", "beverages", "desserts", "other"];

const words = (list) => new RegExp(`\\b(?:${list})\\b`);

// First match wins, so the more specific names come first: "pani puri" is a
// snack before "puri" is South Indian, and "ice cream" is a dessert before
// "cream" or "milk" can make it a drink.
const RULES = [
    ["biryani", words("bir[iy]?[iy]?a?ni|briyani|biriani")],
    ["noodles", words("noodles?|chow ?mein|hakka|maggi|ramen")],
    ["desserts", words("ice ?cream|kulfi|gulab ?jamun|jamun|halwa|payasam|kheer|cake|brownie|pastry|jalebi|lad+[ou]+o?|sweets?|falooda|pudding|donut|doughnut")],
    ["snacks", words("pani ?p[ou]+ri|dahi ?p[ou]+ri|sev ?p[ou]+ri|bhel ?p[ou]+ri|bhel|chaat|chat|samosas?|bajji|bonda|pakoda|pakora|puffs?|sandwich(?:es)?|cutlet|fries|rolls?|burger|momos?|channa|chana|sundal|vada ?pav|pizza|nuggets")],
    ["beverages", words("teas?|chai|coffees?|kaapi|latte|cappuccino|espresso|mocha|frappe|juices?|milk ?shakes?|shakes?|smoothies?|lassi|butter ?milk|rose ?milk|badam ?milk|milk|boost|horlicks|sodas?|cola|water|drinks?|mojito|lemonade|nimbu|jal ?jeera|sh[ae]rbat|sherbet|coolers?")],
    ["south-indian", words("dosa[i]?|thosai|idl[iy]s?|vada[i]?|uth?app?am|oothappam|pongal|upma|appam|idiyappam|puttu|p[ou]+ris?|par+ot+a|barotta|porotta|kothu")],
    ["meals", words("meals?|thali|fried ?rice|rice|pulao|pulav|pilaf|chapath?is?|chapatti|roti|naan|combo|curry|kurma|paneer|gravy|paratha|khichdi")],
];

const normalise = (text) => String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const match = (text) => RULES.find(([, pattern]) => pattern.test(text))?.[0];

function suggestGroup({ name, description, category } = {}) {
    return match(normalise(name))
        || (category === "drinks" ? "beverages" : category === "snacks" ? "snacks" : null)
        || match(normalise(description))
        || "other";
}

/** The staff override when there is one, otherwise the suggestion. */
const groupOf = (item) => (GROUPS.includes(item.group) ? item.group : suggestGroup(item));

const DIETS = ["veg", "nonveg"];

/** "veg", "nonveg", or null where nobody has recorded it ("snacks" and "drinks" do not say). */
const dietOf = (item) => (DIETS.includes(item.diet) ? item.diet : DIETS.includes(item.category) ? item.category : null);

module.exports = { GROUPS, DIETS, suggestGroup, groupOf, dietOf };
