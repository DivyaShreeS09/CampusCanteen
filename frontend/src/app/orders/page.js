"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import Layout from "@/components/layout";
import Badge from "@/components/badge";
import Freshness from "@/components/freshness";
import { Notice, PageHead, Skeletons } from "@/components/ui";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/poll";
import { useLive } from "@/lib/live";
import { useRequireRole } from "@/lib/session";
import { rupees, istDateTime, itemsSummary, TIMELINE, mergeOrders } from "@/lib/format";
import { counterName } from "@/lib/brand";

const PROGRESS = [
  { label: "Approved", from: ["ACCEPTED", "PAYMENT_VERIFIED", "PREPARING", "READY", "PICKUP_VERIFIED", "COMPLETED"] },
  { label: "Paid", from: ["PAYMENT_VERIFIED", "PREPARING", "READY", "PICKUP_VERIFIED", "COMPLETED"] },
  { label: "Preparing", from: ["PREPARING", "READY", "PICKUP_VERIFIED", "COMPLETED"] },
  { label: "Ready", from: ["READY", "PICKUP_VERIFIED", "COMPLETED"] },
  { label: "Done", from: ["COMPLETED"] },
];

function message(order) {
  return {
    PENDING: "Waiting for staff to review your order.",
    ACCEPTED: order.paymentStatus === "FAILED" ? "Your last payment attempt failed. You can try again." : `Order accepted. Pay before ${istDateTime(order.paymentExpiresAt)}.`,
    PAYMENT_VERIFIED: "Payment verified. The kitchen will start shortly.",
    PREPARING: "Your order is being prepared.",
    READY: "Ready! Show the PIN below at the counter.",
    PICKUP_VERIFIED: "Handover verified. Please confirm you received your food.",
    COMPLETED: "Picked up. Enjoy your meal!",
    REJECTED: order.cancelReason || "Rejected by counter staff.",
    CANCELLED: order.cancelReason || "This order was cancelled.",
    EXPIRED: "This order expired.",
    REFUND_PENDING: "A refund is due. The counter is processing it.",
    REFUNDED: "Your payment has been refunded.",
  }[order.status];
}

function OrderCard({ order, onAction, busy }) {
  const canCancel = order.status === "PENDING" || order.status === "ACCEPTED";
  const paid = ["PAID", "REFUND_PENDING", "REFUNDED"].includes(order.paymentStatus);
  const tone = order.status === "READY" ? "success" : ["REJECTED", "CANCELLED", "EXPIRED"].includes(order.status) ? "error" : "info";

  return (
    <article className="orderCard" data-testid={`order-${order.code}`}>
      <div className="orderTop">
        <div>
          <h2 className="orderId">#{order.code}</h2>
          <div className="orderMiniMeta">{counterName(order.canteen)} · {order.slot || "No slot"} · {istDateTime(order.createdAt)}</div>
        </div>
        <div className="staffbadges"><Badge status={order.status} /></div>
      </div>

      <div className={`notice notice-${tone}`}>{message(order)}</div>

      <div className="orderMeta"><div><strong>Items:</strong> {itemsSummary(order.items)}</div></div>

      {order.pickupCode && (
        <div className="pinBox">
          <div>Pickup PIN — show only at the counter</div>
          <div className="pin" data-testid="pickup-pin">{order.pickupCode}</div>
          <button type="button" className="linkBtn" disabled={busy} onClick={() => onAction(order, "pickup-code")}>Generate a new PIN</button>
        </div>
      )}

      <div className="orderProgressRow">
        {PROGRESS.map(({ label, from }) => (
          <div key={label} className={`progressStep ${from.includes(order.status) ? "done" : ""}`}>{label}</div>
        ))}
      </div>

      <ul className="timeline">
        {TIMELINE.filter(([key]) => order[key]).map(([key, label]) => <li key={key}><strong>{label}</strong> {istDateTime(order[key])}</li>)}
      </ul>

      <div className="orderActions row">
        <span className="amountChip">{rupees(order.totalPaise)}</span>
        {order.status === "ACCEPTED" && (order.paymentVerifying
          ? <Link href={`/pay/${order._id}`} className="btn">Confirming your payment…</Link>
          : <Link href={`/pay/${order._id}`} className="btn btn-primary">Pay Now →</Link>)}
        {order.status === "PICKUP_VERIFIED" && (
          <button type="button" className="btn btn-success" disabled={busy} onClick={() => onAction(order, "complete")}>✓ Confirm Pickup</button>
        )}
        {paid && <Link href={`/orders/${order._id}/receipt`} className="btn">Receipt</Link>}
        {canCancel && (
          <button type="button" className="btn" disabled={busy} onClick={() => window.confirm(`Cancel order #${order.code}?`) && onAction(order, "cancel")}>Cancel order</button>
        )}
      </div>
    </article>
  );
}

function OrdersContent() {
  const params = useSearchParams();
  const user = useRequireRole("student");
  const [tab, setTab] = useState("active");
  const [active, setActive] = useState([]);
  const [history, setHistory] = useState({ orders: [], nextCursor: null });
  const [busyId, setBusyId] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [live, setLive] = useState(false);

  // Nothing is refreshed once every order is finished. While orders are open,
  // changes are pushed; polling is the fallback (slow for refunds, which take days).
  const hasActive = active.length > 0;
  const moving = active.some((o) => o.status !== "REFUND_PENDING");
  const activePoll = usePoll(async (signal, fresh) => {
    const data = await api("/api/orders/my?scope=active&limit=50", { signal, conditional: true, fresh });
    setActive(data.orders);
  }, !hasActive ? 0 : live || !moving ? 60000 : 7000, user?.id ?? null);
  const connected = useLive(Boolean(user) && hasActive, activePoll.notify);
  if (connected !== live) setLive(connected);

  const historyPoll = usePoll(async (signal) => {
    const data = await api("/api/orders/my?scope=history", { signal });
    setHistory(data);
  }, 0, user && tab === "history" ? "history" : null);

  async function act(order, action) {
    setBusyId(order._id);
    setError("");
    try {
      await api(`/api/orders/${order._id}/${action}`, { method: "POST" });
    } catch (err) {
      setError(err.message);
    } finally {
      await activePoll.refresh();
      setBusyId("");
    }
  }

  async function loadMore() {
    setLoadingMore(true);
    try {
      const data = await api(`/api/orders/my?scope=history&cursor=${encodeURIComponent(history.nextCursor)}`);
      setHistory((h) => ({ orders: mergeOrders(h.orders, data.orders), nextCursor: data.nextCursor }));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingMore(false);
    }
  }

  const current = tab === "active" ? activePoll : historyPoll;
  const orders = tab === "active" ? active : history.orders;

  return (
    <>
      <PageHead kicker="My Orders" title="Track your orders" sub="Track every step from approval to pickup. This page updates itself.">
        {["active", "history"].map((key) => (
          <button key={key} type="button" aria-pressed={tab === key} className={`btn ${tab === key ? "btn-primary" : ""}`} onClick={() => setTab(key)}>
            {key === "active" ? "Active" : "History"}
          </button>
        ))}
      </PageHead>

      {params.get("placed") && <Notice tone="success">Order placed. Staff will review it shortly.</Notice>}
      <Notice>{error}</Notice>
      {tab === "active"
        ? <Freshness poll={activePoll} live={hasActive ? connected : undefined} maxAgeMs={hasActive ? 90000 : 0} what="Your order status" pinned />
        : current.error && <Notice>{current.error.message} <button type="button" className="linkBtn" onClick={current.refresh}>Retry</button></Notice>}

      {!current.loaded ? <Skeletons count={3} height={160} label="Loading orders" /> : current.error && !current.updatedAt && !orders.length ? null : orders.length === 0 ? (
        <div className="emptyState">
          <h3>{tab === "active" ? "No active orders" : "No past orders"}</h3>
          <p><Link href="/menu" className="linkBtn">Browse the menu</Link></p>
        </div>
      ) : (
        <div className="orderGrid">
          {orders.map((order) => <OrderCard key={order._id} order={order} onAction={act} busy={busyId === order._id} />)}
        </div>
      )}

      {tab === "history" && history.nextCursor && (
        <div className="row centered">
          <button type="button" className="btn" onClick={loadMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load older orders"}</button>
        </div>
      )}
    </>
  );
}

export default function OrdersPage() {
  return (
    <Layout>
      <Suspense fallback={<Skeletons label="Loading orders" />}>
        <OrdersContent />
      </Suspense>
    </Layout>
  );
}
