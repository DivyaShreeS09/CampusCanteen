// Display names only. The API and database keep their own codes ("MAIN", "SCAS"),
// so a counter can be renamed here (or by environment variable) without touching
// any record.
export const BRAND = { name: "CampusCanteen", tagline: "Order Ahead. Skip the Queue.", color: "#f45d22" };

const NAMES = {
  MAIN: process.env.NEXT_PUBLIC_COUNTER_MAIN_NAME || "Main Counter",
  SCAS: process.env.NEXT_PUBLIC_COUNTER_SCAS_NAME || "Snack Counter",
};

export const counterName = (code) => NAMES[code] || code;

/** For schedule entries and permissions, which may cover every counter. */
export const scopeName = (code) => (code === "ALL" || code === "BOTH" ? "All counters" : counterName(code));

/** The counters customers can order from, e.g. "MAIN" for a single-counter business. */
const configured = (process.env.NEXT_PUBLIC_COUNTERS || "MAIN,SCAS")
  .split(",")
  .map((code) => code.trim())
  .filter((code) => code in NAMES);
export const CUSTOMER_COUNTERS = configured.length ? configured : ["MAIN"];
