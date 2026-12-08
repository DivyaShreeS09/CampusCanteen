// Mirrors the server's /api/staff/orders filters, so that incremental updates
// land in (or leave) the list exactly as a fresh query would.
const IST_OFFSET_MS = 330 * 60 * 1000;

export const EMPTY_FILTERS = { scope: "active", canteen: "", date: "", status: "", slot: "", q: "" };

export const istDate = (value) => new Date(new Date(value).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

export function toQuery(filters) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    // An explicit status already says which orders are wanted.
    if (value && !(key === "scope" && filters.status)) params.set(key, value);
  }
  return params.toString();
}

export function matches(order, filters) {
  if (filters.canteen && order.canteen !== filters.canteen) return false;
  if (filters.status === "PAYMENT_FAILED") {
    if (order.status !== "ACCEPTED" || order.paymentStatus !== "FAILED") return false;
  } else if (filters.status) {
    if (order.status !== filters.status) return false;
  } else if (filters.scope !== "all" && order.active !== (filters.scope === "active")) {
    return false;
  }
  if (filters.slot && order.slot !== filters.slot) return false;
  if (filters.date && istDate(order.createdAt) !== filters.date) return false;
  const q = filters.q.trim();
  if (q && order.code !== q.replace(/^#/, "").toUpperCase() && !order.studentName.toLowerCase().startsWith(q.toLowerCase())) return false;
  return true;
}
