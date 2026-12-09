// Photographs for the demonstration menu, matched by dish name. A photograph chosen in the
// menu manager always wins; these only fill the gap where an item has none.
import { PHOTO_CREDITS } from "../data/photoCredits.js";

const BY_NAME = new Map(PHOTO_CREDITS.map((p) => [p.item.toLowerCase(), `/food/${p.file}`]));

/** The picture for a dish, or "" when there is none. */
export const photoFor = (name) => BY_NAME.get(String(name || "").trim().toLowerCase()) || "";
