import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { parseCart, readCart, writeCart, changeQuantity, totalPaise, revalidate, mergeGuestCarts, MAX_QUANTITY } from "../src/lib/cart.js";
import { safeNext, homeFor } from "../src/lib/redirect.js";
import { rupees, istDateTime, mergeOrders, pickupLabel } from "../src/lib/format.js";
import { nextDelay, isTransient } from "../src/lib/poll.js";
import { matches, toQuery, istDate, EMPTY_FILTERS } from "../src/lib/staffFilters.js";
import { fromIstInput } from "../src/lib/istInput.js";
import { minutesSeconds, secondsLeft } from "../src/lib/countdown.js";
import { api, ApiError, serverNow, setCsrfToken, clearCache } from "../src/lib/api.js";
import { connectLive, reconnectDelay } from "../src/lib/live.js";
import { freshness, LIVE_GRACE_MS } from "../src/lib/freshness.js";
import { photoFor } from "../src/lib/photos.js";
import { PHOTO_CREDITS } from "../src/data/photoCredits.js";
import { dietOf, filterMenu, filtersFromQuery, groupsIn, highlights } from "../src/lib/menu.js";
import { clockLabel, describeOrdering, openingLabel } from "../src/lib/ordering.js";
import { counterName, scopeName } from "../src/lib/brand.js";

const store = new Map();
globalThis.window = {
  localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  dispatchEvent: () => true,
};
beforeEach(() => store.clear());

const dosa = { menuItemId: "a", name: "Dosa", pricePaise: 3000 };

test("carts are separate per user and per canteen", () => {
  writeCart("u1", "MAIN", changeQuantity([], dosa, 2));
  assert.equal(readCart("u1", "MAIN")[0].quantity, 2);
  assert.deepEqual(readCart("u1", "SCAS"), []);
  assert.deepEqual(readCart("u2", "MAIN"), []);
});

test("quantities are bounded and zero removes the line", () => {
  let lines = changeQuantity([], dosa, 999);
  assert.equal(lines[0].quantity, MAX_QUANTITY);
  lines = changeQuantity(lines, dosa, -MAX_QUANTITY);
  assert.deepEqual(lines, []);
  assert.deepEqual(changeQuantity([], dosa, -1), []);
});

test("corrupt stored carts are ignored", () => {
  for (const raw of ["{", "{}", "null", '[{"menuItemId":1}]', '[{"menuItemId":"a","quantity":-2}]']) {
    assert.deepEqual(parseCart(raw), [], raw);
  }
});

test("revalidation drops unavailable items and reports new prices", () => {
  const lines = [{ ...dosa, quantity: 2 }, { menuItemId: "b", name: "Tea", pricePaise: 1200, quantity: 1 }, { menuItemId: "c", name: "Poori", pricePaise: 3500, quantity: 1 }];
  const result = revalidate(lines, [{ _id: "a", name: "Dosa", pricePaise: 3500 }, { _id: "c", name: "Poori", pricePaise: 3500, soldOut: true }]);
  assert.deepEqual(result.removed, ["Tea", "Poori"]);
  assert.deepEqual(result.repriced, ["Dosa"]);
  assert.equal(totalPaise(result.lines), 7000);
});

test("a guest cart follows the visitor into their account", () => {
  writeCart(null, "MAIN", changeQuantity([], dosa, 1));
  writeCart("u1", "MAIN", changeQuantity([], dosa, 2));
  mergeGuestCarts("u1");
  assert.equal(readCart("u1", "MAIN")[0].quantity, 3);
  assert.deepEqual(readCart(null, "MAIN"), []);
});

test("redirect targets are limited to this site", () => {
  assert.equal(safeNext("/orders?placed=1"), "/orders?placed=1");
  for (const bad of ["//evil.example", "https://evil.example", "/\\evil", "javascript:alert(1)", "/login", null, `/${"a".repeat(300)}`]) {
    assert.equal(safeNext(bad, "/menu"), "/menu", String(bad));
  }
  assert.equal(homeFor({ role: "admin" }), "/admin");
  assert.equal(homeFor({ role: "staff" }), "/staff/orders");
  assert.equal(homeFor({ role: "student" }), "/menu");
});

test("money and India time are formatted independently of the device", () => {
  assert.equal(rupees(12050), "₹120.5");
  assert.match(istDateTime("2030-01-07T05:45:00Z"), /11:15/);
  assert.match(pickupLabel({ pickupDate: "2030-01-07", slot: "11:15 AM" }), /^7 Jan, 11:15 AM$/);
  assert.equal(pickupLabel({}), "—");
  assert.equal(istDate("2030-01-06T20:00:00Z"), "2030-01-07");
  assert.equal(fromIstInput("2030-01-07T11:15"), "2030-01-07T05:45:00.000Z");
});

test("merged orders stay newest first and never move backwards", () => {
  const order = (id, createdAt, updatedAt, status) => ({ _id: id, createdAt, updatedAt, status });
  const merged = mergeOrders(
    [order("b", "2030-01-02", "2030-01-02T10", "READY"), order("a", "2030-01-02", "2030-01-02T10", "PENDING")],
    [order("b", "2030-01-02", "2030-01-02T09", "PREPARING"), order("c", "2030-01-03", "2030-01-03", "PENDING")]
  );
  assert.deepEqual(merged.map((o) => o._id), ["c", "b", "a"]);
  assert.equal(merged[1].status, "READY");
});

test("polling is jittered, backs off and is capped", () => {
  assert.equal(nextDelay(5000, 0, 0.5), 5000);
  assert.equal(nextDelay(5000, 0, 0), 4000);
  assert.equal(nextDelay(5000, 1, 0.5), 5000);
  assert.equal(nextDelay(5000, 3, 0.5), 20000);
  assert.equal(nextDelay(5000, 10, 0.5), 60000);
  // A live page polls once a minute, but a failed refresh must not wait that long.
  assert.equal(nextDelay(60000, 0, 0.5), 60000);
  assert.equal(nextDelay(60000, 1, 0.5), 5000);
  assert.equal(nextDelay(60000, 5, 0.5), 60000);
  assert.equal(nextDelay(0, 1, 0.5), 5000);
  assert.ok(isTransient({ status: 0 }) && isTransient({ status: 503 }) && isTransient({ status: 429 }));
  assert.ok(!isTransient({ status: 404 }) && !isTransient({ status: 401 }) && !isTransient(null));
});

test("staff filters match what the server would return", () => {
  const order = { canteen: "MAIN", status: "ACCEPTED", paymentStatus: "FAILED", active: true, slot: "11:15 AM", createdAt: "2030-01-06T20:00:00Z", code: "AB12CD", studentName: "Asha Kumar" };
  const check = (patch) => matches(order, { ...EMPTY_FILTERS, ...patch });
  assert.ok(check({}));
  assert.ok(check({ status: "PAYMENT_FAILED", canteen: "MAIN", slot: "11:15 AM", date: "2030-01-07" }));
  assert.ok(check({ q: "#ab12cd" }));
  assert.ok(check({ q: "asha" }));
  for (const miss of [{ scope: "history" }, { canteen: "SCAS" }, { status: "READY" }, { slot: "12:00 PM" }, { date: "2030-01-06" }, { q: "kumar" }]) {
    assert.ok(!check(miss), JSON.stringify(miss));
  }
  assert.equal(toQuery({ ...EMPTY_FILTERS, status: "READY", q: "a b" }), "status=READY&q=a+b");
});

test("the API client shares identical reads and sends the CSRF token only on writes", async () => {
  const calls = [];
  globalThis.fetch = async (path, options) => {
    calls.push({ path, ...options });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  setCsrfToken("token-1");
  await Promise.all([api("/api/menu"), api("/api/menu")]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers["X-CSRF-Token"], undefined);
  await api("/api/orders", { method: "POST", body: {} });
  assert.equal(calls[1].headers["X-CSRF-Token"], "token-1");
});

test("busy servers are retried once for reads and never for writes", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ message: "busy" }), { status: 503 });
  };
  await assert.rejects(api("/api/slots"), (err) => err instanceof ApiError && err.status === 503);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(api("/api/orders", { method: "POST", body: {} }), ApiError);
  assert.equal(calls, 1);
});

test("an unchanged conditional read reuses the last answer until we change something", async () => {
  clearCache();
  const sent = [];
  globalThis.fetch = async (path, options) => {
    sent.push(options.headers["If-None-Match"] || null);
    if (options.method === "POST") return new Response("{}", { status: 200 });
    if (options.headers["If-None-Match"] === '"v1"') return new Response(null, { status: 304 });
    return new Response(JSON.stringify({ n: 1 }), { status: 200, headers: { ETag: '"v1"' } });
  };
  const read = () => api("/api/orders/my", { conditional: true });
  assert.deepEqual(await read(), { n: 1 });
  assert.deepEqual(await read(), { n: 1 });
  await api("/api/orders/x/cancel", { method: "POST" });
  await read();
  assert.deepEqual(sent, [null, '"v1"', null, null]);
});

test("a shed request is retried once because it was never processed; a background one waits", async () => {
  clearCache();
  let calls = 0;
  let busy = true;
  globalThis.fetch = async () => {
    calls += 1;
    if (busy) return new Response(JSON.stringify({ code: "OVERLOADED" }), { status: 503 });
    return new Response("{}", { status: 200, headers: { ETag: '"v2"' } });
  };
  await assert.rejects(api("/api/pay/orders/x/verify", { method: "POST", body: {} }), ApiError);
  assert.equal(calls, 2);
  busy = false;
  await api("/api/orders/my?x", { conditional: true });
  busy = true;
  calls = 0;
  await assert.rejects(api("/api/orders/my?x", { conditional: true }), ApiError);
  assert.equal(calls, 1);
});

/** A stand-in for EventSource and the page's visibility. */
function fakeLive() {
  const sources = [];
  const doc = new EventTarget();
  doc.hidden = false;
  const createSource = () => {
    const source = new EventTarget();
    source.closed = false;
    source.close = () => { source.closed = true; };
    sources.push(source);
    return source;
  };
  return { sources, doc, createSource, emit: (type) => sources.at(-1).dispatchEvent(new Event(type)) };
}

test("live updates catch up on connect, pause when hidden and reconnect after errors", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sources, doc, createSource, emit } = fakeLive();
  const status = [];
  let changes = 0;
  const kinds = [];
  const stop = connectLive((pushed) => { changes += 1; kinds.push(pushed); }, (up) => status.push(up), { createSource, doc });

  emit("ready");
  emit("changed");
  emit("ping");
  assert.deepEqual([changes, status], [2, [true]]);
  assert.deepEqual(kinds, [false, true], "only a reported change demands a full read");

  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.ok(sources[0].closed);
  t.mock.timers.tick(120000);
  assert.equal(sources.length, 1, "nothing reconnects while hidden");

  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  emit("ready");
  assert.deepEqual([sources.length, changes], [2, 3]);

  sources[1].onerror();
  assert.deepEqual(status, [true, false, true, false]);
  t.mock.timers.tick(3001);
  assert.equal(sources.length, 3);

  emit("ready");
  t.mock.timers.tick(40001); // silence: the connection is presumed dead
  assert.ok(sources[2].closed);

  stop();
  t.mock.timers.tick(600000);
  assert.equal(sources.length, 3);
});

test("reconnects are spread out and back off", () => {
  assert.equal(reconnectDelay(0, 0), 1000);
  assert.equal(reconnectDelay(0, 1), 3000);
  assert.equal(reconnectDelay(3, 0.5), 16000);
  assert.equal(reconnectDelay(20, 0.5), 60000);
});

test("a screen is only called current when it can be", () => {
  const now = 1_000_000;
  const check = (state) => freshness({ updatedAt: now - 1000, maxAgeMs: 90000, now, ...state });
  assert.equal(check({}), "current");
  assert.equal(check({ online: false }), "offline");
  assert.equal(check({ failed: true }), "stale");
  assert.equal(check({ updatedAt: now - 90001 }), "stale", "a read that never came back, or a phone that slept");
  assert.equal(check({ updatedAt: now - 600000, maxAgeMs: 0 }), "current", "finished orders are not expected to refresh");
  assert.equal(check({ liveDownSince: now - LIVE_GRACE_MS + 1 }), "current", "a routine reconnect is not announced");
  assert.equal(check({ liveDownSince: now - LIVE_GRACE_MS }), "disconnected");
  assert.equal(check({ liveDownSince: now - 60000, failed: true }), "stale", "old data matters more than how it arrives");
});

const menu = [
  { _id: "1", name: "Veg Biryani", description: "", category: "veg", group: "biryani" },
  { _id: "2", name: "Chicken Biryani", description: "", category: "nonveg", group: "biryani", tag: "BESTSELLER" },
  { _id: "3", name: "Tea", description: "Hot", category: "drinks", group: "beverages" },
  { _id: "4", name: "Samosa", description: "", category: "snacks", group: "snacks", soldOut: true },
  { _id: "5", name: "Mystery", description: "", category: "veg", group: null, suggestedGroup: "other" },
];
const names = (items) => items.map((i) => i.name);

test("menu sections show only what exists and filters combine", () => {
  assert.deepEqual(groupsIn(menu).map(([key]) => key), ["biryani", "snacks", "beverages", "other"]);
  assert.deepEqual(names(filterMenu(menu, { group: "biryani", vegOnly: true })), ["Veg Biryani"]);
  assert.deepEqual(names(filterMenu(menu, { search: " beverages " })), ["Tea"]);
  // Snacks and drinks are not assumed to be vegetarian.
  assert.deepEqual(names(filterMenu(menu, { vegOnly: true })), ["Veg Biryani", "Mystery"]);
  assert.equal(filterMenu(menu).length, menu.length);
  assert.deepEqual(filtersFromQuery("veg"), { group: "all", vegOnly: true });
  assert.deepEqual(filtersFromQuery("snacks"), { group: "snacks", vegOnly: false });
  for (const other of ["nonveg", "toString", null, undefined]) assert.deepEqual(filtersFromQuery(other), { group: "all", vegOnly: false }, String(other));
});

test("an older server's menu gets no invented sections, and diet is never guessed", () => {
  const old = [{ _id: "1", name: "Coffee", description: "", category: "drinks" }, { _id: "2", name: "Poori", description: "", category: "veg" }];
  assert.deepEqual(groupsIn(old), []);
  assert.equal(highlights(old).length, 2);
  assert.deepEqual(names(filterMenu(old, { search: "more" })), []);
  assert.deepEqual(old.map(dietOf), [null, "veg"]);
  assert.equal(dietOf({ category: "drinks", diet: "veg" }), "veg");
  assert.equal(dietOf({ category: "veg", diet: null }), null, "the server's answer wins");
});

test("front-page highlights lead with tagged items and never offer sold-out ones", () => {
  assert.deepEqual(names(highlights(menu, 3)), ["Chicken Biryani", "Veg Biryani", "Tea"]);
  assert.ok(!names(highlights(menu)).includes("Samosa"));
});

test("ordering status is described from the server's answer, never assumed", () => {
  assert.equal(clockLabel("00:05"), "12:05 AM");
  assert.equal(clockLabel("13:15"), "1:15 PM");
  assert.equal(describeOrdering(undefined).title, "Status unavailable");
  const windows = [{ start: "08:00", end: "11:00" }, { start: "12:00", end: "15:00" }];
  const open = describeOrdering({ open: true, today: windows, current: windows[1] });
  assert.deepEqual([open.title, open.window.range, open.hours.length], ["Ordering Open", "12:00 PM – 3:00 PM", 2]);
  for (const code of ["SWITCHED_OFF", "PAUSED", "TEMPORARY_CLOSURE"]) {
    assert.equal(describeOrdering({ open: false, code }).title, "Ordering Temporarily Paused", code);
  }
  for (const code of ["OUTSIDE_HOURS", "HOLIDAY", "NOT_OPERATING"]) {
    assert.equal(describeOrdering({ open: false, code }).title, "Ordering Closed", code);
  }
  assert.equal(openingLabel(null), null);
  assert.equal(openingLabel({ date: "2030-01-07", time: "08:00", today: true }), "Today at 8:00 AM");
  assert.match(openingLabel({ date: "2030-01-07", time: "08:00", today: false }), /^Monday.*7 Jan.* at 8:00 AM$/);
});

test("customers read counter names, not internal codes", () => {
  assert.deepEqual([counterName("MAIN"), counterName("SCAS")], ["Main Counter", "Snack Counter"]);
  assert.equal(scopeName("ALL"), "All counters");
});

test("demo data, starter files and institution artwork are not part of the app", () => {
  for (const path of ["src/mock", "public/next.svg", "public/vercel.svg", "src/lib/auth.js"]) {
    assert.ok(!existsSync(new URL(`../${path}`, import.meta.url)), path);
  }
});

test("the payment countdown never goes below zero or past the deadline", () => {
  const now = Date.parse("2030-01-07T05:35:00Z");
  assert.equal(secondsLeft("2030-01-07T05:40:00Z", now), 300);
  assert.equal(secondsLeft("2030-01-07T05:34:00Z", now), 0);
  assert.equal(secondsLeft(undefined, now), 0);
  assert.equal(minutesSeconds(300), "5:00");
  assert.equal(minutesSeconds(9), "0:09");
});

test("countdowns use the server's clock when the device's is wrong", async () => {
  const original = globalThis.fetch;
  const behind = Date.now() - 3600000;
  globalThis.fetch = async () => new Response("{}", { status: 200, headers: { date: new Date(behind).toUTCString() } });
  try {
    await api("/api/clock", { method: "POST" });
    assert.ok(Math.abs(serverNow() - behind) < 3000);
    globalThis.fetch = async () => new Response("{}", { status: 200, headers: { date: new Date().toUTCString() } });
    await api("/api/clock", { method: "POST" });
    assert.ok(Math.abs(serverNow() - Date.now()) < 2000);
  } finally {
    globalThis.fetch = original;
  }
});

test("every demonstration dish has a rights-cleared photograph, with its licence on record", () => {
  const dishes = ["Veg Fried Rice", "Plain Dosa", "Podi Dosa", "Poori", "Parotta", "Chicken Fried Rice", "Chicken Biryani", "Chicken Noodles",
    "Samosa", "Bhelpuri", "Pani Poori", "Masala Channa", "Dahi Puri", "Tea", "Coffee", "Lemon Juice", "Orange Juice", "Watermelon Juice", "Rose Milk"];
  for (const name of dishes) assert.match(photoFor(name), /^\/food\/[a-z-]+\.jpg$/, name);
  assert.equal(photoFor("  PLAIN dosa "), photoFor("Plain Dosa"));
  assert.equal(photoFor("Something staff added"), "");
  assert.equal(photoFor(undefined), "");
  for (const p of PHOTO_CREDITS) {
    assert.ok(existsSync(new URL(`../public/food/${p.file}`, import.meta.url)), p.file);
    assert.match(p.license, /^(CC0|Public domain|CC BY(-SA)? [0-9.]+)$/, p.item);
    assert.match(p.source, /^https:\/\/commons\.wikimedia\.org\//, p.item);
    assert.ok(p.author, p.item);
  }
});
