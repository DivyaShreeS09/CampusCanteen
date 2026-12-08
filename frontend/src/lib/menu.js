// Menu sections, tags and filtering, kept free of React so they can be tested.
export const GROUPS = [
  ["meals", "Meals"],
  ["biryani", "Biryani"],
  ["south-indian", "South Indian"],
  ["noodles", "Noodles"],
  ["snacks", "Snacks"],
  ["beverages", "Beverages"],
  ["desserts", "Desserts"],
  ["other", "More"], // anything the rules cannot place
];

export const GROUP_LABEL = Object.fromEntries(GROUPS);

export const DIET_LABEL = { veg: "Veg", nonveg: "Non-veg" };

export const TAG_LABEL = { BESTSELLER: "Bestseller", TRENDING: "Trending", QUICK_PICK: "Quick Pick", NEW: "New" };

/** The staff menu has the override and the suggestion; the public menu has the result. */
export const groupOf = (item) => item.group || item.suggestedGroup || "other";

/** False when the server sends no sections at all (an older release): then none are invented. */
export const hasSections = (items) => items.some((item) => item.group || item.suggestedGroup);

const present = (items) => {
  const found = new Set(items.map(groupOf));
  return GROUPS.filter(([key]) => found.has(key));
};

/** Only the sections this menu actually has, in a fixed order. */
export const groupsIn = (items) => (hasSections(items) ? present(items) : []);

/** "veg", "nonveg" or null where it has not been recorded. Never guessed. */
export const dietOf = (item) =>
  item.diet !== undefined ? item.diet : item.category === "veg" || item.category === "nonveg" ? item.category : null;

export function filterMenu(items, { group = "all", vegOnly = false, search = "" } = {}) {
  const q = search.trim().toLowerCase();
  return items.filter(
    (item) =>
      (group === "all" || groupOf(item) === group) &&
      (!vegOnly || dietOf(item) === "veg") &&
      `${item.name} ${item.description} ${hasSections([item]) ? GROUP_LABEL[groupOf(item)] : ""}`.toLowerCase().includes(q)
  );
}

/** Understands section links, including the older ?category=veg and ?category=nonveg. */
export function filtersFromQuery(category) {
  if (category === "veg") return { group: "all", vegOnly: true };
  return { group: Object.hasOwn(GROUP_LABEL, category ?? "") ? category : "all", vegOnly: false };
}

/** A varied handful for the front page: tagged items first, then one section at a time. */
export function highlights(items, limit = 8) {
  const available = items.filter((i) => !i.soldOut);
  const picked = available.filter((i) => i.tag);
  const queues = present(available).map(([key]) => available.filter((i) => !i.tag && groupOf(i) === key));
  while (picked.length < limit && queues.some((q) => q.length)) {
    for (const queue of queues) if (queue.length && picked.length < limit) picked.push(queue.shift());
  }
  return picked.slice(0, limit);
}
