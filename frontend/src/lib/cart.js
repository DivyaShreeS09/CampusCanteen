// Carts are stored per user and per canteen, so MAIN and SCAS never mix and a
// shared phone does not leak one student's cart to another. Prices here are for
// display only; the server always recalculates.
import { useMemo, useSyncExternalStore } from "react";

export const CANTEENS = ["MAIN", "SCAS"];
export const MAX_QUANTITY = 50;
const CANTEEN_KEY = "sc:canteen";
const EVENT = "sc:cart";

const keyFor = (owner, canteen) => `sc:cart:v2:${owner || "guest"}:${canteen}`;
const storage = () => (typeof window === "undefined" ? null : window.localStorage);
const notify = () => { if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT)); };

export function parseCart(raw) {
  try {
    const data = JSON.parse(raw || "[]");
    if (!Array.isArray(data)) return [];
    return data.filter((l) => l && typeof l.menuItemId === "string" && Number.isInteger(l.quantity) && l.quantity > 0);
  } catch {
    return [];
  }
}

export const readCart = (owner, canteen) => parseCart(storage()?.getItem(keyFor(owner, canteen)));

export function writeCart(owner, canteen, lines) {
  try {
    if (lines.length) storage()?.setItem(keyFor(owner, canteen), JSON.stringify(lines));
    else storage()?.removeItem(keyFor(owner, canteen));
  } catch { /* private browsing or full storage */ }
  notify();
}

export function changeQuantity(lines, item, delta) {
  const next = lines.map((l) => ({ ...l }));
  let line = next.find((l) => l.menuItemId === item.menuItemId);
  if (!line) {
    if (delta <= 0) return next;
    line = { menuItemId: item.menuItemId, name: item.name, pricePaise: item.pricePaise, quantity: 0 };
    next.push(line);
  }
  line.quantity = Math.min(MAX_QUANTITY, line.quantity + delta);
  return next.filter((l) => l.quantity > 0);
}

export const totalPaise = (lines) => lines.reduce((sum, l) => sum + l.pricePaise * l.quantity, 0);

/** Brings a cart in line with the current menu and says what changed. */
export function revalidate(lines, menu) {
  const available = new Map(menu.filter((m) => !m.soldOut).map((m) => [m._id, m]));
  const removed = [];
  const repriced = [];
  const next = [];
  for (const line of lines) {
    const item = available.get(line.menuItemId);
    if (!item) {
      removed.push(line.name);
      continue;
    }
    if (item.pricePaise !== line.pricePaise) repriced.push(item.name);
    next.push({ ...line, name: item.name, pricePaise: item.pricePaise });
  }
  const changed = removed.length > 0 || repriced.length > 0 || next.some((l, i) => l.name !== lines[i].name);
  return { lines: next, removed, repriced, changed };
}

/** What a visitor added before signing in follows them into their account. */
export function mergeGuestCarts(userId) {
  for (const canteen of CANTEENS) {
    const guest = readCart(null, canteen);
    if (!guest.length) continue;
    const mine = readCart(userId, canteen);
    writeCart(userId, canteen, guest.reduce((lines, g) => changeQuantity(lines, g, g.quantity), mine));
    writeCart(null, canteen, []);
  }
}

const subscribe = (listener) => {
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", listener); // other tabs
  return () => {
    window.removeEventListener(EVENT, listener);
    window.removeEventListener("storage", listener);
  };
};

export function useCart(owner, canteen) {
  const raw = useSyncExternalStore(subscribe, () => (canteen ? storage()?.getItem(keyFor(owner, canteen)) || "[]" : "[]"), () => "[]");
  return useMemo(() => parseCart(raw), [raw]);
}

export function useCartCount(owner) {
  return useSyncExternalStore(
    subscribe,
    () => CANTEENS.reduce((n, c) => n + readCart(owner, c).reduce((s, l) => s + l.quantity, 0), 0),
    () => 0
  );
}

export function useCanteen() {
  return useSyncExternalStore(
    subscribe,
    () => {
      const saved = storage()?.getItem(CANTEEN_KEY);
      return CANTEENS.includes(saved) ? saved : null;
    },
    () => null
  );
}

export function selectCanteen(canteen) {
  try { storage()?.setItem(CANTEEN_KEY, canteen); } catch { /* ignore */ }
  notify();
}
