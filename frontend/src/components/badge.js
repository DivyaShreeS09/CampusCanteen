// Status badge — maps order and payment states to labels and colours.
import { STATUS_LABEL } from "@/lib/format";

const AMBER = { bg: "#fffbeb", color: "#92400e", border: "#fde68a" };
const BLUE = { bg: "#eff6ff", color: "#1e40af", border: "#bfdbfe" };
const ORANGE = { bg: "#fff7ed", color: "#9a3412", border: "#fdba74" };
const GREEN = { bg: "#f0fdf4", color: "#166534", border: "#86efac" };
const RED = { bg: "#fff5f5", color: "#b91c1c", border: "#fecaca" };
const PURPLE = { bg: "#faf5ff", color: "#6d28d9", border: "#ddd6fe" };
const GREY = { bg: "#f3f4f6", color: "#4b5563", border: "#e5e7eb" };

const STYLE = {
  PENDING: AMBER, ACCEPTED: BLUE, PAYMENT_VERIFIED: GREEN, PREPARING: ORANGE, READY: GREEN,
  PICKUP_VERIFIED: GREEN, COMPLETED: GREEN, REJECTED: RED, CANCELLED: RED, EXPIRED: GREY,
  REFUND_PENDING: PURPLE, REFUNDED: PURPLE,
  PAID: GREEN, FAILED: RED, UNPAID: AMBER,
};
const EXTRA = { PAID: "Paid", FAILED: "Payment failed", UNPAID: "Unpaid" };

export default function Badge({ status }) {
  const { bg, color, border } = STYLE[status] ?? GREY;
  return (
    <span className="statusBadge" style={{ background: bg, color, borderColor: border }}>
      {STATUS_LABEL[status] ?? EXTRA[status] ?? status}
    </span>
  );
}
