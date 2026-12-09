"use client";

import { useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import Layout from "@/components/layout";
import Badge from "@/components/badge";
import Freshness from "@/components/freshness";
import { Notice, PageHead, Skeletons, Field, Dialog } from "@/components/ui";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/poll";
import { useLive } from "@/lib/live";
import { useRequireRole, can } from "@/lib/session";
import { rupees, istDateTime, pickupLabel, STATUS_LABEL } from "@/lib/format";
import { counterName } from "@/lib/brand";

const CANCELLABLE = ["PENDING", "ACCEPTED", "PAYMENT_VERIFIED", "PREPARING", "READY"];
const FINISHED = ["COMPLETED", "REJECTED", "CANCELLED", "EXPIRED", "REFUNDED"];

const INFO = {
  PICKUP_VERIFIED: ["success", "Handover verified. Waiting for the customer to confirm; it completes automatically after two hours."],
  COMPLETED: ["success", "Order completed and picked up."],
  REJECTED: ["error", "Order rejected."],
  CANCELLED: ["error", "Order cancelled."],
  EXPIRED: ["info", "Order expired."],
  REFUND_PENDING: ["warning", "A refund is due for this order."],
  REFUNDED: ["info", "Payment refunded."],
};

function Detail({ user }) {
  const { id } = useParams();
  const [order, setOrder] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [pin, setPin] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const [dialog, setDialog] = useState(null); // "cancel" | "refund"
  const [cancelReason, setCancelReason] = useState("");
  const base = `/api/staff/orders/${encodeURIComponent(id)}`;

  const [live, setLive] = useState(false);
  const finished = Boolean(order) && FINISHED.includes(order.status);
  const poll = usePoll(async (signal, fresh) => {
    setOrder(await api(base, { signal, conditional: true, fresh }));
  }, finished ? 0 : live ? 60000 : 8000, base);
  const connected = useLive(!finished, poll.notify);
  if (connected !== live) setLive(connected);

  /** Nothing on screen changes until the server has answered. */
  async function run(name, path, options, success) {
    setBusy(name);
    setError("");
    setDone("");
    try {
      const data = await api(`${base}/${path}`, options);
      setOrder(data.order || data);
      setDone(typeof success === "function" ? success(data) : success);
      return true;
    } catch (err) {
      setError(err.message);
      poll.refresh();
      return false;
    } finally {
      setBusy("");
    }
  }

  const post = (name, path, body, success) => run(name, path, { method: "POST", body }, success);

  if (!order) {
    return (
      <>
        <PageHead kicker="Staff panel" title={poll.error ? "Order unavailable" : "Loading order…"} />
        <Notice>{poll.error?.message}</Notice>
        {!poll.error && <Skeletons count={2} height={140} />}
        <Link href="/staff/orders" className="btn">← Back to orders</Link>
      </>
    );
  }

  const { status } = order;
  const manage = can(user, "orders:manage");
  const refunder = can(user, "refunds:issue");
  const button = (name, label, onClick, tone = "btn-primary") => (
    <button type="button" className={`btn ${tone}`} disabled={Boolean(busy)} onClick={onClick}>{busy === name ? "Please wait…" : label}</button>
  );

  return (
    <>
      <PageHead kicker={`Staff panel · ${counterName(order.canteen)}`} title={`Order #${order.code}`} sub={`${order.studentName} · pickup ${pickupLabel(order)}`}>
        <Link href="/staff/orders" className="btn">← Back to orders</Link>
      </PageHead>

      <Freshness poll={poll} live={finished ? undefined : connected} maxAgeMs={finished ? 0 : 90000} what="This order" pinned />
      {order.reviewFlag && <Notice tone="warning">Payment needs review: {order.reviewFlag}. Check the Razorpay dashboard.</Notice>}

      <div className="orderBoard">
      <section className="panel">
        <div className="rowBetween">
          <h2>Items</h2>
          <div className="row">
            <Badge status={status} />
            {order.paymentStatus === "PAID" && status !== "PAYMENT_VERIFIED" && <Badge status="PAID" />}
            {order.paymentStatus === "FAILED" && <Badge status="FAILED" />}
          </div>
        </div>
        {order.items.map((item, i) => (
          <div className="rowBetween" key={i}>
            <span>{item.name} × {item.quantity}</span>
            <span>{rupees(item.unitPricePaise * item.quantity)}</span>
          </div>
        ))}
        <div className="rowBetween"><strong>Total</strong><strong>{rupees(order.totalPaise)}</strong></div>
        {order.cancelReason && <p>Reason: {order.cancelReason}</p>}
      </section>

      <section className="panel boardActions" aria-labelledby="actions-title">
        <h2 id="actions-title">Actions</h2>
        <Notice>{error}</Notice>
        <Notice tone="success">{done}</Notice>
        {INFO[status] && <Notice tone={INFO[status][0]}>{INFO[status][1]}</Notice>}
        {status === "ACCEPTED" && (
          <Notice tone={order.paymentStatus === "FAILED" ? "error" : "info"}>
            {order.paymentStatus === "FAILED" ? "The last payment attempt failed; the customer can retry." : "Waiting for the customer to pay."} Window closes {istDateTime(order.paymentExpiresAt)}.
          </Notice>
        )}
        {!manage && <Notice tone="info">You can view this order but not change it.</Notice>}

        {manage && status === "PENDING" && (
          <div className="formStack">
            <Field label="Reason shown to the customer if rejected (optional)">
              <input maxLength={200} value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
            </Field>
            <div className="row">
              {button("accept", "✓ Accept Order", () => post("accept", "decision", { decision: "ACCEPT" }, "Order accepted. The customer can now pay."), "btn-success")}
              {button("reject", "✕ Reject Order", () => post("reject", "decision", { decision: "REJECT", ...(rejectReason.trim() ? { reason: rejectReason.trim() } : {}) }, "Order rejected."), "btn-danger")}
            </div>
          </div>
        )}

        {manage && status === "READY" && (
          order.pickupLocked ? <Notice tone="warning">Too many wrong PINs. Ask the customer to generate a new PIN in My Orders.</Notice> : (
            <form className="row" onSubmit={async (e) => { e.preventDefault(); if (await post("pin", "verify-pickup", { code: pin }, "PIN verified. Hand over the food.")) setPin(""); }}>
              <Field label="Customer's 6-digit pickup PIN">
                <input inputMode="numeric" autoComplete="off" pattern="\d{6}" maxLength={6} required value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} />
              </Field>
              <button className="btn btn-success" disabled={Boolean(busy) || pin.length !== 6}>{busy === "pin" ? "Checking…" : "Verify pickup"}</button>
            </form>
          )
        )}

        {manage && (
          <div className="row spaced">
            {status === "PAYMENT_VERIFIED" && button("preparing", "Start Preparing", () => run("preparing", "status", { method: "PUT", body: { status: "PREPARING" } }, "Marked as preparing."))}
            {status === "PREPARING" && button("ready", "✓ Mark as Ready", () => run("ready", "status", { method: "PUT", body: { status: "READY" } }, "Marked ready. The customer has been updated."))}
            {order.razorpayOrderId && button("reconcile", "Check payment with Razorpay", () => post("reconcile", "reconcile", undefined, (d) => `Checked: ${d.outcome.replace(/_/g, " ")}.`), "")}
            {CANCELLABLE.includes(status) && status !== "PENDING" && button("cancel", "Cancel order", () => setDialog("cancel"), "btn-danger")}
          </div>
        )}

        {status === "REFUND_PENDING" && (
          refunder
            ? <div className="row spaced">{button("refund", order.refundStatus === "processing" ? "Refund processing — check again" : `Refund ${rupees(order.totalPaise)}`, () => setDialog("refund"), "btn-danger")}</div>
            : <Notice tone="info">Someone with refund permission needs to issue this refund.</Notice>
        )}
      </section>

      <section className="panel">
        <h2>History</h2>
        <ul className="timeline">
          {order.history.map((h, i) => (
            <li key={i}><strong>{STATUS_LABEL[h.status] || h.status}</strong> {istDateTime(h.at)} · {h.role === "student" ? "customer" : h.role}{h.note ? ` · ${h.note}` : ""}</li>
          ))}
        </ul>
        {order.attempts.length > 0 && (
          <>
            <h2>Payment attempts</h2>
            <div className="tableWrap" tabIndex={0} role="region" aria-label="Payment attempts">
              <table className="dataTable">
                <thead><tr><th>When</th><th>Payment ID</th><th>Status</th><th>Amount</th><th>Method</th><th>Problem</th></tr></thead>
                <tbody>
                  {order.attempts.map((a, i) => (
                    <tr key={i}>
                      <td>{istDateTime(a.at)}</td><td>{a.paymentId || "—"}</td><td>{a.status}</td>
                      <td>{a.amountPaise != null ? rupees(a.amountPaise) : "—"}</td><td>{a.method || "—"}</td><td>{a.error || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
      </div>

      {dialog === "cancel" && (
        <Dialog title={`Cancel order #${order.code}`} onClose={() => setDialog(null)}>
          <form className="formStack" onSubmit={async (e) => { e.preventDefault(); setDialog(null); await post("cancel", "cancel", { reason: cancelReason.trim() }, "Order cancelled."); }}>
            {order.paymentStatus === "PAID" && <Notice tone="warning">This order is paid. Cancelling makes a refund due.</Notice>}
            <Field label="Reason (shown to the customer)"><input required minLength={3} maxLength={200} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} /></Field>
            <button className="btn btn-danger">Cancel this order</button>
          </form>
        </Dialog>
      )}
      {dialog === "refund" && (
        <Dialog title="Confirm refund" onClose={() => setDialog(null)}>
          <p>Refund {rupees(order.totalPaise)} to {order.studentName} through Razorpay? This cannot be undone.</p>
          <div className="row">
            <button type="button" className="btn btn-danger" onClick={async () => { setDialog(null); await post("refund", "refund", undefined, (d) => (d.status === "REFUNDED" ? "Refund completed." : "Refund requested; waiting for Razorpay.")); }}>Issue refund</button>
            <button type="button" className="btn" onClick={() => setDialog(null)}>Keep payment</button>
          </div>
        </Dialog>
      )}
    </>
  );
}

export default function StaffOrderDetailPage() {
  const user = useRequireRole("staff", "admin");
  return <Layout>{user ? <Detail user={user} /> : <Skeletons label="Loading" />}</Layout>;
}
