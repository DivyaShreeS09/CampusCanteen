"use client";

// One shared view of "who is signed in", held in memory only. The credential
// itself is an HttpOnly cookie that scripts cannot read.
import { useEffect, useSyncExternalStore } from "react";
import { usePathname, useRouter } from "next/navigation";
import { api, clearCache, setCsrfToken, setUnauthenticatedHandler } from "./api";
import { mergeGuestCarts } from "./cart";
import { homeFor } from "./redirect";

const LOADING = { ready: false, user: null };
let state = LOADING;
let loading = null;
const listeners = new Set();

function publish(next) {
  state = next;
  listeners.forEach((listener) => listener());
}

export function setSession(data) {
  setCsrfToken(data?.csrfToken);
  clearCache(); // never show one account's remembered data to another
  if (data?.user?.role === "student") mergeGuestCarts(data.user.id);
  publish({ ready: true, user: data?.user || null });
}

setUnauthenticatedHandler(() => setSession(null));

function loadSession() {
  loading ||= api("/api/auth/me")
    .then(setSession)
    .catch(() => publish({ ready: true, user: null }))
    .finally(() => { loading = null; });
  return loading;
}

export async function logout() {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } finally {
    setSession(null);
  }
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useSession() {
  const snapshot = useSyncExternalStore(subscribe, () => state, () => LOADING);
  useEffect(() => {
    if (!state.ready) loadSession();
  }, []);
  return snapshot;
}

// These only decide what to show. The API enforces every permission itself.
export const can = (user, permission) => user?.role === "admin" || Boolean(user?.permissions?.includes(permission));
export const canteensOf = (user) => (user?.role === "admin" ? ["MAIN", "SCAS"] : user?.canteens || []);

/** The signed-in user when they hold one of `roles`; otherwise redirects away. */
export function useRequireRole(...roles) {
  const router = useRouter();
  const pathname = usePathname();
  const { ready, user } = useSession();
  const allowed = Boolean(user) && roles.includes(user.role);

  useEffect(() => {
    if (!ready || allowed) return;
    router.replace(user ? homeFor(user) : `/login?next=${encodeURIComponent(pathname)}`);
  }, [ready, allowed, user, router, pathname]);

  return allowed ? user : null;
}
