"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { freshness } from "@/lib/freshness";

const clockTime = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", second: "2-digit" });

const watchNetwork = (changed) => {
  window.addEventListener("online", changed);
  window.addEventListener("offline", changed);
  return () => {
    window.removeEventListener("online", changed);
    window.removeEventListener("offline", changed);
  };
};
const useOnline = () => useSyncExternalStore(watchNetwork, () => navigator.onLine, () => true);

/** The time, refreshed often enough to notice data going out of date. */
function useNow() {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 2000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, []);
  return now;
}

/** When the pushed-update connection was lost, or null while it is fine or not wanted. */
function useDownSince(live) {
  const down = live === false;
  const [since, setSince] = useState(null);
  useEffect(() => {
    const timer = setTimeout(() => setSince(down ? Date.now() : null), 0);
    return () => clearTimeout(timer);
  }, [down]);
  return down ? since : null;
}

/**
 * Warns when the screen may be showing old information. `poll` is the result of
 * usePoll. Pass `live` (true or false) only where changes are normally pushed.
 * `pinned` keeps the warning in view on screens people watch while scrolled.
 */
export default function Freshness({ poll, live, maxAgeMs = 90000, pinned = false, what = "This information" }) {
  const online = useOnline();
  const now = useNow();
  const liveDownSince = useDownSince(live);
  const { updatedAt, error, refresh } = poll;
  const state = freshness({ online, failed: Boolean(error), updatedAt, maxAgeMs, liveDownSince, now: now || updatedAt || 0 });
  if (state === "current") return null;

  const last = updatedAt ? `Last updated ${clockTime.format(updatedAt)}.` : "Nothing has been loaded yet.";
  const text = {
    offline: `You are offline. ${what} may be out of date. ${last}`,
    stale: `${error ? `${error.message} ` : ""}${what} may be out of date. ${last}`,
    disconnected: `Live updates are disconnected. Checking every few seconds instead. ${last}`,
  }[state];

  return (
    <div className={`notice notice-${state === "disconnected" ? "info" : "warning"} ${pinned ? "freshnessPinned" : ""}`}
      role="status" data-testid="freshness" data-state={state}>
      {text}{" "}
      {state === "stale" && <button type="button" className="linkBtn" onClick={refresh}>Retry now</button>}
    </div>
  );
}
