// The menu photographs, matched by dish name. A photograph chosen in the menu manager always
// wins; these only fill the gap where an item has none (the demonstration database stores none).
// Parotta is left out on purpose: its picture carries another site's watermark, so it shows the
// plain placeholder until an image that may be used is supplied.
const FILE = {
  "veg fried rice": "Veg fried rice",
  "plain dosa": "Plain dosa",
  "podi dosa": "podi dosa",
  "poori": "poori",
  "chicken fried rice": "Chicken fried rice",
  "chicken biryani": "Chicken Biriyani",
  "chicken noodles": "Chicken noodles",
  "samosa": "Samosa",
  "bhelpuri": "Bhelpuri",
  "pani poori": "Pani poori",
  "masala channa": "Masala channa",
  "dahi puri": "dahi puri",
  "tea": "Tea",
  "coffee": "Coffee",
  "lemon juice": "lemon juice",
  "orange juice": "orange juice",
  "watermelon juice": "Water melon juice",
  "rose milk": "Rose milk",
};

export const PHOTO_FILES = Object.values(FILE).map((name) => `/menu/${name}.png`);

/** The picture for a dish, or "" when there is none. */
export const photoFor = (name) => {
  const file = FILE[String(name || "").trim().toLowerCase()];
  return file ? `/menu/${file}.png` : "";
};
