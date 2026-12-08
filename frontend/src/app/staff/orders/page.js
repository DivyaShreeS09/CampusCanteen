"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import Layout from "@/components/layout";
import Badge from "@/components/badge";
import OrderingSwitches from "@/components/orderingSwitches";
import Freshness from "@/components/freshness";
import DemandPanel from "@/components/demandPanel";
import { Notice, PageHead, Skeletons, Field } from "@/components/ui";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/poll";
import { useLive } from "@/lib/live";
import { useRequireRole, canteensOf } from "@/lib/session";
import { rupees, istDateTime, itemsSummary, mergeOrders, STATUS_LABEL } from "@/lib/format";
import { EMPTY_FILTERS, matches, toQuery } from "@/lib/staffFilters";
import { counterName } from "@/lib/brand";

const REFRESH_MS = 5000; // used while live updates are not connected
const SAFETY_MS = 60000;
const FULL_RELOAD_MS = 5 * 60000;

const CARDS = [
  { status: "PENDING", label: "Pending Review", hint: "Accept or reject" },
  { status: "ACCEPTED", label: "Awaiting Payment", hint: "Waiting for the customer" },
  { status: "PAYMENT_VERIFIED", label: "Paid", hint: "Start preparing" },
  { status: "PREPARING", label: "Preparing", hint: "In the kitchen" },
  { status: "READY", label: "Ready", hint: "Verify pickup PIN" },
  { status: "REFUND_PENDING", label: "Refunds Due", hint: "Needs a refund" },
];

/** Changes since the last poll, following pages; null means "too many, reload". */
async function fetchChanges(since, signal, name, fresh) {
  const orders = [];
  let cursor = "";
  for (let page = 0; page < 5; page += 1) {
    const data = await api(`/api/staff/orders/changes?since=${encodeURIComponent(since)}${cursor && `&cursor=${encodeURIComponent(cursor)}`}`, { signal, conditional: !cursor && name, fresh });
    orders.push(...data.orders);
    if (!data.nextCursor) return { orders, serverTime: data.serverTime };
    cursor = data.nextCursor;
  }
  return null;
}

function OrderCard({ order }) {
  const urgent = order.status === "PENDING";
  return (
    <Link href={`/staff/order/${order._id}`} data-testid={`order-${order.code}`}
      className={`staffOrderCard ${urgent ? "urgent" : ""}`}>
      <div className="staffOrderTop">
        <div>
          <div className="staffOrderId">#{order.code}</div>
          <div className="staffStudentName">{order.studentName}</div>
        </div>
        <div className="staffbadges">
          <Badge status={order.status} />
          {order.status === "ACCEPTED" && order.paymentStatus === "FAILED" && <Badge status="FAILED" />}
          <span className="slotChip">{counterName(order.canteen)}</span>
        </div>
      </div>
      <div className="staffOrderItems">{itemsSummary(order.items)}</div>
      {order.reviewFlag && <Notice tone="warning">Payment needs review: {order.reviewFlag}</Notice>}
      <div className="staffMetaRow">
        <span className="slotChip">{order.slot || "—"}</span>
        <span className="amountChip">{rupees(order.totalPaise)}</span>
        <span className="orderMiniMeta">Placed {istDateTime(order.createdAt)}</span>
      </div>
      <div className="staffOrderFooter"><span className="viewLinkText">Open order →</span></div>
    </Link>
  );
}

function Dashboard({ user }) {
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [search, setSearch] = useState("");
  const [showDemand, setShowDemand] = useState(false);
  const [list, setList] = useState({ key: null, orders: [], nextCursor: null, updatedAt: null });
  const [summary, setSummary] = useState(null);
  const [slotLabels, setSlotLabels] = useState([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const sync = useRef({ key: null, since: null, fullAt: 0 });
  const key = toQuery(filters);
  const [live, setLive] = useState(false);

  const poll = usePoll(async (signal, fresh) => {
    const state = sync.current;
    let changes = null;
    if (state.key === key && Date.now() - state.fullAt < FULL_RELOAD_MS) changes = await fetchChanges(state.since, signal, `staff-changes:${key}`, fresh);

    if (changes) {
      sync.current = { ...state, since: changes.serverTime };
      setList((l) => ({ ...l, orders: mergeOrders(l.orders, changes.orders).filter((o) => matches(o, filters)), updatedAt: changes.serverTime }));
    } else {
      const data = await api(`/api/staff/orders?${key}`, { signal });
      sync.current = { key, since: data.serverTime, fullAt: Date.now() };
      setList({ key, orders: data.orders, nextCursor: data.nextCursor, updatedAt: data.serverTime });
    }
    if (!changes || changes.orders.length) setSummary(await api("/api/staff/orders/summary", { signal, conditional: true, fresh }));
  }, live ? SAFETY_MS : REFRESH_MS, key);
  const connected = useLive(true, poll.notify);
  if (connected !== live) setLive(connected);

  usePoll(async (signal) => {
    const slots = await api("/api/staff/slots", { signal });
    setSlotLabels([...new Set(slots.map((s) => s.time))]);
  }, 0);

  const change = (patch) => { setError(""); setFilters((f) => ({ ...f, ...patch })); };
  const reload = () => { sync.current = { key: null, since: null, fullAt: 0 }; poll.refresh(); };

  async function loadMore() {
    setLoadingMore(true);
    setError("");
    try {
      const data = await api(`/api/staff/orders?${key}&cursor=${encodeURIComponent(list.nextCursor)}`);
      setList((l) => (l.key === key ? { ...l, orders: mergeOrders(l.orders, data.orders), nextCursor: data.nextCursor } : l));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingMore(false);
    }
  }

  const loading = list.key !== key;
  const canteens = canteensOf(user);

  return (
    <>
      <PageHead kicker="Staff panel" title="Counter Control"
        sub={`Live orders for ${canteens.map(counterName).join(" and ")}.${list.updatedAt ? ` Updated ${istDateTime(list.updatedAt)}.` : ""}`}>
        <button type="button" className="btn" aria-pressed={showDemand} onClick={() => setShowDemand((v) => !v)}>
          {showDemand ? "Hide demand" : "Show demand"}
        </button>
        <button type="button" className="btn" onClick={reload}>↻ Refresh</button>
      </PageHead>

      <OrderingSwitches user={user} />
      {showDemand && <DemandPanel />}

      <div className="staffStatsGrid">
        {CARDS.map(({ status, label, hint }) => (
          <button key={status} type="button" aria-pressed={filters.status === status}
            className={`staffStatCard ${filters.status === status ? "selected" : ""}`}
            onClick={() => change({ status: filters.status === status ? "" : status, scope: "active" })}>
            <div className="staffStatLabel">{label}</div>
            <div className="staffStatValue">{summary ? summary.counts[status] : "—"}</div>
            <div className="staffStatHint">{hint}</div>
          </button>
        ))}
      </div>

      <section className="panel" aria-label="Filter orders">
        <div className="row filterTabs">
          {[["active", "Active"], ["history", "History"]].map(([scope, label]) => (
            <button key={scope} type="button" aria-pressed={!filters.status && filters.scope === scope}
              className={`filterChip ${!filters.status && filters.scope === scope ? "active" : ""}`}
              onClick={() => change({ scope, status: "" })}>
              {label}
            </button>
          ))}
          <button type="button" aria-pressed={filters.status === "PAYMENT_FAILED"}
            className={`filterChip ${filters.status === "PAYMENT_FAILED" ? "active" : ""}`}
            onClick={() => change({ status: filters.status === "PAYMENT_FAILED" ? "" : "PAYMENT_FAILED", scope: "active" })}>
            Payment failed{summary ? ` (${summary.paymentFailed})` : ""}
          </button>
          <button type="button" className="linkBtn" onClick={() => { setSearch(""); change(EMPTY_FILTERS); }}>Clear filters</button>
        </div>

        <form className="formGrid filterForm" onSubmit={(e) => { e.preventDefault(); change({ q: search.trim() }); }}>
          <Field label="Food counter">
            <select value={filters.canteen} onChange={(e) => change({ canteen: e.target.value })}>
              <option value="">All mine</option>
              {canteens.map((c) => <option key={c} value={c}>{counterName(c)}</option>)}
            </select>
          </Field>
          <Field label="Status">
            <select value={filters.status} onChange={(e) => change({ status: e.target.value })}>
              <option value="">Any in view</option>
              {Object.entries(STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              <option value="PAYMENT_FAILED">Payment failed</option>
            </select>
          </Field>
          <Field label="Order date"><input type="date" value={filters.date} onChange={(e) => change({ date: e.target.value })} /></Field>
          <Field label="Pickup slot">
            <select value={filters.slot} onChange={(e) => change({ slot: e.target.value })}>
              <option value="">Any slot</option>
              {slotLabels.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </Field>
          <Field label="Order code or customer name" hint="Names: last 7 days, or the order date chosen"><input type="search" maxLength={40} value={search} onChange={(e) => setSearch(e.target.value)} /></Field>
          <button className="btn">Search</button>
        </form>
      </section>

      <Notice>{error}</Notice>
      <Freshness poll={{ ...poll, refresh: reload }} live={connected} what="This order list" pinned />

      {loading ? (!poll.error && <Skeletons label="Loading orders" />) : list.orders.length === 0 ? (
        <div className="emptyState">
          <h3>No orders here</h3>
          <p>New orders appear automatically.</p>
        </div>
      ) : (
        <div className="staffOrderGrid">
          {list.orders.map((order) => <OrderCard key={order._id} order={order} />)}
        </div>
      )}

      {!loading && list.nextCursor && (
        <div className="row centered">
          <button type="button" className="btn" onClick={loadMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load older orders"}</button>
        </div>
      )}
    </>
  );
}

export default function StaffOrdersPage() {
  const user = useRequireRole("staff", "admin");
  return <Layout>{user ? <Dashboard user={user} /> : <Skeletons label="Loading" />}</Layout>;
}
