const money = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 0, maximumFractionDigits: 2 });
const dateTime = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export const rupees = (paise) => money.format((paise || 0) / 100);
export const istDateTime = (value) => (value ? dateTime.format(new Date(value)) : "—");
const day = new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", day: "numeric", month: "short" });
/** "9 Dec, 11:59 PM" from the stored pickup date and slot label, which are already local. */
export const pickupLabel = ({ pickupDate, slot }) =>
  [pickupDate && day.format(new Date(`${pickupDate}T00:00:00Z`)), slot].filter(Boolean).join(", ") || "—";
export const itemsSummary = (items) => (items || []).map((i) => `${i.name} ×${i.quantity}`).join(", ");

export const STATUS_LABEL = {
  PENDING: "Pending review",
  ACCEPTED: "Awaiting payment",
  PAYMENT_VERIFIED: "Paid",
  PREPARING: "Preparing",
  READY: "Ready for pickup",
  PICKUP_VERIFIED: "Handed over",
  COMPLETED: "Completed",
  REJECTED: "Rejected",
  CANCELLED: "Cancelled",
  EXPIRED: "Expired",
  REFUND_PENDING: "Refund pending",
  REFUNDED: "Refunded",
};

export const TIMELINE = [
  ["createdAt", "Placed"],
  ["acceptedAt", "Accepted"],
  ["paidAt", "Paid"],
  ["preparingAt", "Preparing"],
  ["readyAt", "Ready"],
  ["pickupVerifiedAt", "Handed over"],
  ["completedAt", "Completed"],
  ["rejectedAt", "Rejected"],
  ["cancelledAt", "Cancelled"],
  ["expiredAt", "Expired"],
  ["refundedAt", "Refunded"],
];

/** Merge incoming records by id, keeping the immutable newest-first order. */
export function mergeOrders(current, incoming) {
  const byId = new Map(current.map((o) => [o._id, o]));
  for (const order of incoming) {
    const known = byId.get(order._id);
    // Overlapping polls may deliver an older copy; never move backwards.
    if (!known || !known.updatedAt || order.updatedAt >= known.updatedAt) byId.set(order._id, order);
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b._id.localeCompare(a._id));
}
