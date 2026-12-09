"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import Layout from "@/components/layout";
import Badge from "@/components/badge";
import Freshness from "@/components/freshness";
import { Notice, PageHead, Skeletons } from "@/components/ui";
import { api, serverNow } from "@/lib/api";
import { minutesSeconds, secondsLeft } from "@/lib/countdown";
import { usePoll } from "@/lib/poll";
import { useLive } from "@/lib/live";
import { useRequireRole } from "@/lib/session";
import { rupees, istDateTime, itemsSummary } from "@/lib/format";
import { BRAND, counterName } from "@/lib/brand";

const RAZORPAY_SCRIPT_SRC = "https://checkout.razorpay.com/v1/checkout.js";

const HEADING = {
  PENDING: ["Waiting for approval", "Staff have not accepted this order yet."],
  ACCEPTED: ["Complete Payment", "Pay securely via Razorpay — UPI, cards, netbanking and wallets."],
  PAYMENT_VERIFIED: ["Payment Verified", "Your order is queued for the kitchen."],
  PREPARING: ["Being Prepared", "Your order is being prepared in the kitchen."],
  READY: ["Ready for Pickup!", "Show your pickup PIN from My Orders at the counter."],
  PICKUP_VERIFIED: ["Handed over", "Confirm pickup on the My Orders page."],
  COMPLETED: ["Order Completed", "Thank you!"],
  REJECTED: ["Order Rejected", "Nothing needs to be paid."],
  CANCELLED: ["Order Cancelled", "Nothing needs to be paid."],
  EXPIRED: ["Payment Window Closed", "Please place a new order."],
  REFUND_PENDING: ["Refund Pending", "The counter is refunding this payment."],
  REFUNDED: ["Refunded", "Your payment has been returned."],
};

function loadRazorpayScript() {
  return new Promise((resolve, reject) => {
    if (window.Razorpay) return resolve();
    const script = document.createElement("script");
    script.src = RAZORPAY_SCRIPT_SRC;
    script.onload = () => resolve();
    script.onerror = () => { script.remove(); reject(new Error("Failed to load the payment window. Check your connection.")); };
    document.body.appendChild(script);
  });
}

/**
 * Seconds left to pay, ticking; null when there is no deadline, and for the
 * instant before the first reading. The time is held in state: reading the clock
 * while rendering lets the compiler reuse the first answer, and the timer freezes.
 */
function useSecondsLeft(deadline) {
  const [now, setNow] = useState(null);
  useEffect(() => {
    if (!deadline) return undefined;
    const first = setTimeout(() => setNow(serverNow()), 0);
    const timer = setInterval(() => setNow(serverNow()), 1000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [deadline]);
  return deadline && now !== null ? secondsLeft(deadline, now) : null;
}

export default function PaymentPage() {
  const { token } = useParams();
  const user = useRequireRole("student");
  const [order, setOrder] = useState(null);
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState("");
  const [info, setInfo] = useState("");
  const [simulated, setSimulated] = useState(false);
  const orderId = useRef(null);
  const checked = useRef(false);

  const waiting = !order || ["ACCEPTED", "PAYMENT_VERIFIED", "PREPARING", "PENDING"].includes(order.status);
  const [live, setLive] = useState(false);
  const poll = usePoll(async (signal, fresh) => {
    orderId.current ||= (await api(`/api/pay/lookup/${encodeURIComponent(token)}`, { signal })).orderId;
    let next = await api(`/api/orders/${orderId.current}`, { signal, conditional: true, fresh });
    // Opened again after a closed tab or dropped connection: ask the gateway once.
    if (!checked.current && next.status === "ACCEPTED") {
      checked.current = true;
      next = await api(`/api/pay/orders/${orderId.current}/check`, { method: "POST" }).then((r) => r.order).catch(() => next);
    }
    setOrder(next);
  }, !waiting ? 0 : live ? 60000 : 8000, user ? token : null);
  const connected = useLive(Boolean(user) && waiting, poll.notify);
  if (connected !== live) setLive(connected);

  const left = useSecondsLeft(order?.status === "ACCEPTED" ? order.paymentExpiresAt : null);
  const closed = left === 0;

  // Asks the gateway what happened, for a payment this page was not told about.
  async function check() {
    try {
      setOrder((await api(`/api/pay/orders/${orderId.current}/check`, { method: "POST" })).order);
    } catch {
      poll.refresh();
    }
  }

  // At the deadline, look once more before showing the order as unpaid.
  const askGateway = useRef(check);
  useEffect(() => { askGateway.current = check; });
  useEffect(() => {
    if (closed) askGateway.current();
  }, [closed]);
  // A signed payment the gateway has not confirmed yet: ask again every few seconds.
  const confirming = Boolean(order?.paymentVerifying);
  useEffect(() => {
    if (!confirming) return undefined;
    const timer = setInterval(() => askGateway.current(), 8000);
    return () => clearInterval(timer);
  }, [confirming]);

  async function confirm(razorpayPaymentId, razorpaySignature) {
    setInfo("Confirming your payment…");
    try {
      const result = await api(`/api/pay/orders/${orderId.current}/verify`, { method: "POST", body: { razorpayPaymentId, razorpaySignature } });
      setOrder(result.order);
      setInfo(["pending", "verifying"].includes(result.outcome) ? "Payment received and awaiting confirmation. This page will update." : "");
    } catch (err) {
      setInfo("");
      setPayError(`${err.message} If money was debited it will be confirmed automatically — do not pay again yet.`);
      poll.refresh();
    } finally {
      setPaying(false);
    }
  }

  async function pay() {
    if (paying) return;
    setPaying(true);
    setPayError("");
    setInfo("");
    try {
      const session = await api(`/api/pay/orders/${orderId.current}/start`, { method: "POST" });
      const remaining = secondsLeft(session.expiresAt, serverNow());
      if (!remaining) {
        setPaying(false);
        return poll.refresh();
      }

      // Development and test environments only; the route does not exist otherwise.
      if (session.keyId === "mock") {
        setSimulated(true);
        const mock = await api(`/api/pay/orders/${orderId.current}/mock-pay`, { method: "POST", body: {} });
        return confirm(mock.razorpayPaymentId, mock.razorpaySignature);
      }

      await loadRazorpayScript();
      const checkout = new window.Razorpay({
        key: session.keyId,
        order_id: session.razorpayOrderId,
        amount: session.amountPaise,
        currency: session.currency,
        name: BRAND.name,
        description: `Order #${order.code}`,
        prefill: { name: user?.name || "", email: user?.email || "" },
        theme: { color: BRAND.color },
        method: { upi: true, card: true, netbanking: true, wallet: true },
        handler: (r) => confirm(r.razorpay_payment_id, r.razorpay_signature),
        timeout: remaining, // Checkout closes with the order's own payment window
        modal: { ondismiss: () => { setPaying(false); check(); } },
      });
      checkout.on("payment.failed", () => {
        setPayError("Payment failed or was declined. You can try again.");
        setPaying(false);
      });
      checkout.open();
    } catch (err) {
      setPayError(err.message || "Could not start payment.");
      setPaying(false);
      poll.refresh();
    }
  }

  if (!order) {
    return (
      <Layout>
        <PageHead kicker="Payment" title={poll.error ? "Unavailable" : "Loading…"} />
        {poll.error ? (
          <>
            <Notice>{poll.error.message}</Notice>
            <div className="row">
              <button type="button" className="btn btn-primary" onClick={poll.refresh}>Retry</button>
              <Link href="/orders" className="btn">Back to Orders</Link>
            </div>
          </>
        ) : <Skeletons count={2} height={140} />}
      </Layout>
    );
  }

  const verifying = order.status === "ACCEPTED" && Boolean(order.paymentVerifying);
  const payable = order.status === "ACCEPTED" && !closed && !verifying;
  const [heading, sub] = order.status === "ACCEPTED" && closed
    ? ["Payment Window Closed", "If you have already paid, this page will update. Otherwise place a new order."]
    : HEADING[order.status] || HEADING.ACCEPTED;
  const paid = order.paymentStatus === "PAID";

  return (
    <Layout>
      <PageHead kicker={`Payment · ${counterName(order.canteen)}`} title={heading} sub={sub} />
      <Freshness poll={poll} live={waiting ? connected : undefined} maxAgeMs={waiting ? 90000 : 0} what="This payment status" pinned />

      <div className="detailGrid">
        <section className="detailMainCard">
          <h2 className="detailSectionTitle">Order #{order.code}</h2>
          <div className="detailItemsList">
            <div className="detailItemRow"><div className="detailItemName">{itemsSummary(order.items)}</div></div>
          </div>
          <div className="detailSummaryBox spaced">
            <div className="detailSummaryRow"><span>Pickup slot</span><strong>{order.slot || "—"}</strong></div>
            <div className="detailSummaryRow"><span>Food counter</span><strong>{counterName(order.canteen)}</strong></div>
            <div className="detailSummaryRow total"><span>Total</span><strong>{rupees(order.totalPaise)}</strong></div>
            <div className="detailSummaryRow"><span>Status</span><Badge status={order.status} /></div>
          </div>
        </section>

        <section className="detailSideCard">
          <h2 className="detailSectionTitle">{payable ? "Pay online" : "Order Status"}</h2>

          {paid && (
            <Notice tone="success">
              Payment verified ✓ {rupees(order.totalPaise)}
              {order.paymentMethod ? ` via ${order.paymentMethod.toUpperCase()}` : ""}
              {order.transactionId ? ` · ${order.transactionId}` : ""}
            </Notice>
          )}
          {verifying && <Notice tone="info">We received your payment and are confirming it with Razorpay. Please do not pay again; this page updates by itself.</Notice>}
          {payable && order.paymentStatus === "FAILED" && <Notice>Your last payment attempt did not go through. No amount was captured for it.</Notice>}
          {payable && (
            <div className="upiHintBox">
              <div className="upiHintTitle">Amount to pay</div>
              <div className="upiAmount">{rupees(order.totalPaise)}</div>
              {left !== null && (
                <div className={`payTimer ${left <= 60 ? "isUrgent" : ""}`} role="timer" aria-label="Time left to pay">{minutesSeconds(left)}</div>
              )}
              <div className="upiHintList">Pay before {istDateTime(order.paymentExpiresAt)}</div>
            </div>
          )}

          {simulated && <Notice tone="info">Development mode: this payment is simulated. Razorpay was not contacted.</Notice>}
          <Notice tone="info">{info}</Notice>
          <Notice>{payError}</Notice>

          <div className="detailActionStack">
            {payable && (
              <button type="button" className="btn btn-primary" onClick={pay} disabled={paying}>
                {paying ? "Processing…" : `Pay ${rupees(order.totalPaise)}`}
              </button>
            )}
            {paid && <Link href={`/orders/${order._id}/receipt`} className="btn">View receipt</Link>}
            {(order.status === "EXPIRED" || (order.status === "ACCEPTED" && closed)) && <Link href="/menu" className="btn btn-primary">Order again</Link>}
            <Link href="/orders" className="btn">Back to Orders</Link>
          </div>

          {payable && <div className="paymentNoteBox">Payment is verified automatically — no need to notify staff.</div>}
        </section>
      </div>
    </Layout>
  );
}
