"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import Layout from "@/components/layout";
import Freshness from "@/components/freshness";
import { Notice, PageHead, Skeletons, OrderingBanner } from "@/components/ui";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/poll";
import { useSession } from "@/lib/session";
import { useCanteen, selectCanteen, useCart, readCart, writeCart, changeQuantity, revalidate, totalPaise } from "@/lib/cart";
import { rupees } from "@/lib/format";
import { CUSTOMER_COUNTERS, counterName } from "@/lib/brand";
import { homeFor } from "@/lib/redirect";

/**
 * The same key is reused until the cart or slot changes, so retrying after a
 * dropped connection can never create a second order.
 */
function idempotencyKey(fingerprint) {
  const saved = JSON.parse(sessionStorage.getItem("sc:submit") || "null");
  if (saved?.fingerprint === fingerprint) return saved.key;
  const key = crypto.randomUUID();
  sessionStorage.setItem("sc:submit", JSON.stringify({ fingerprint, key }));
  return key;
}

export default function CheckoutPage() {
  const router = useRouter();
  const { ready, user } = useSession();
  const owner = user?.role === "student" ? user.id : null;
  const canteen = useCanteen() || CUSTOMER_COUNTERS[0];
  const cart = useCart(owner, canteen);

  const [data, setData] = useState({ canteen: null, slots: [], status: null });
  const [slotId, setSlotId] = useState("");
  const [placing, setPlacing] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const submitting = useRef(false);

  useEffect(() => {
    if (user && user.role !== "student") router.replace(homeFor(user));
  }, [user, router]);

  const syncMenu = useCallback((menu) => {
    const result = revalidate(readCart(owner, canteen), menu);
    if (!result.changed) return;
    writeCart(owner, canteen, result.lines);
    const parts = [];
    if (result.removed.length) parts.push(`No longer available: ${result.removed.join(", ")}.`);
    if (result.repriced.length) parts.push(`Price updated: ${result.repriced.join(", ")}.`);
    setNotice(parts.join(" "));
  }, [owner, canteen]);

  const poll = usePoll(async (signal) => {
    const [menu, slots, status] = await Promise.all([
      api(`/api/menu?canteen=${canteen}`, { signal }),
      api(`/api/slots?canteen=${canteen}`, { signal }),
      api("/api/settings/ordering-status", { signal }),
    ]);
    syncMenu(menu);
    setData({ canteen, slots, status });
  }, 20000, ready ? `${canteen}:${owner}` : null);

  const loading = data.canteen !== canteen;
  const state = data.status?.canteens?.[canteen];
  const selected = data.slots.find((s) => s._id === slotId);
  const total = totalPaise(cart);

  const updateQuantity = (line, delta) => {
    setError("");
    writeCart(owner, canteen, changeQuantity(readCart(owner, canteen), line, delta));
  };

  async function placeOrder() {
    if (submitting.current) return;
    setError("");
    if (!cart.length) return setError("Your cart is empty.");
    if (!selected) return setError("Please select a pickup slot.");
    if (!user) return router.push("/login?next=/checkout");

    submitting.current = true;
    setPlacing(true);
    const items = cart.map((l) => ({ menuItemId: l.menuItemId, quantity: l.quantity }));
    try {
      await api("/api/orders", {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey(JSON.stringify([owner, canteen, slotId, selected.pickupDate, items])) },
        body: { canteen, slotId, items, expectedTotalPaise: total },
      });
      sessionStorage.removeItem("sc:submit");
      writeCart(owner, canteen, []);
      router.push("/orders?placed=1");
    } catch (err) {
      setError(err.code === "NETWORK" ? `${err.message} Your cart is saved; pressing Place Order again will not create a duplicate.` : err.message);
      if (["PRICE_CHANGED", "ITEM_UNAVAILABLE", "SLOT_UNAVAILABLE", "OUT_OF_STOCK", "ORDERING_CLOSED"].includes(err.code)) poll.refresh();
    } finally {
      submitting.current = false;
      setPlacing(false);
    }
  }

  return (
    <Layout>
      <PageHead kicker="Checkout" title="Review your order" sub="Confirm your items, choose a pickup slot, and place your order.">
        {CUSTOMER_COUNTERS.length > 1 && CUSTOMER_COUNTERS.map((c) => (
          <button key={c} type="button" aria-pressed={canteen === c} className={`btn ${canteen === c ? "btn-primary" : ""}`}
            onClick={() => { setSlotId(""); setError(""); setNotice(""); selectCanteen(c); }}>
            {counterName(c)} cart
          </button>
        ))}
      </PageHead>
      {!loading && <OrderingBanner state={state} />}
      <Notice tone="warning">{notice}</Notice>
      <Freshness poll={poll} what="Prices, slots and opening status" />

      <div className="detailGrid">
        <section className="detailMainCard">
          <h2 className="detailSectionTitle">Your {counterName(canteen)} items</h2>
          {cart.length === 0 ? (
            <div className="emptyState">
              <h3>Your cart is empty</h3>
              <p>Add items from the <Link href="/menu" className="linkBtn">menu</Link> to continue.</p>
            </div>
          ) : (
            <div className="detailItemsList">
              {cart.map((line) => (
                <div className="detailItemRow" key={line.menuItemId}>
                  <div className="detailItemName">{line.name}</div>
                  <div className="detailItemRight">
                    <button type="button" className="btn btn-small" onClick={() => updateQuantity(line, -1)} aria-label={`Remove one ${line.name}`}>−</button>
                    <span className="qtyTag">{line.quantity}</span>
                    <button type="button" className="btn btn-small" onClick={() => updateQuantity(line, 1)} aria-label={`Add one more ${line.name}`}>+</button>
                    <span className="foodPrice">{rupees(line.pricePaise * line.quantity)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="detailSideCard">
          <h2 className="detailSectionTitle">Order summary</h2>
          <fieldset className="slotSet">
            <legend>Pickup slot (today, IST)</legend>
            {loading ? <Skeletons count={1} height={40} label="Loading slots" /> : (
              <div className="searchRow">
                {data.slots.length === 0 && <span className="sectionSub small">No pickup slots are left for today.</span>}
                {data.slots.map((slot) => (
                  <button key={slot._id} type="button" aria-pressed={slotId === slot._id} className={`filterChip ${slotId === slot._id ? "active" : ""}`} onClick={() => setSlotId(slot._id)}>
                    {slot.time}
                  </button>
                ))}
              </div>
            )}
          </fieldset>

          <div className="detailSummaryBox">
            <div className="detailSummaryRow total"><span>Total</span><strong>{rupees(total)}</strong></div>
          </div>

          <Notice>{error}</Notice>

          <div className="detailActionStack">
            <button type="button" className="btn btn-primary" onClick={placeOrder} disabled={placing || !cart.length || (state && !state.open)}>
              {placing ? "Placing order…" : state && !state.open ? "Ordering closed" : user ? "Place Order" : "Sign in to order"}
            </button>
            <Link className="btn" href="/menu">Back to Menu</Link>
          </div>

          <div className="paymentNoteBox">Orders go to staff for approval first. Once accepted, pay from My Orders.</div>
        </section>
      </div>
    </Layout>
  );
}
