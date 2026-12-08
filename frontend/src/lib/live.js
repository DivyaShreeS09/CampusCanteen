// Live updates over server-sent events. The stream only says "something
// changed"; the page then re-reads through the API. While it is not connected,
// pages fall back to polling.
import { useEffect, useRef, useState } from "react";

const SILENCE_MS = 40000; // the server pings every 15 s

/** Spread out, so a server restart does not bring everyone back at once. */
export const reconnectDelay = (failures, random = Math.random()) => Math.min(2000 * 2 ** failures, 60000) * (0.5 + random);

/** Keeps one stream open while the page is visible. Returns a function that ends it. */
export function connectLive(onChange, onStatus, { createSource = () => new EventSource("/api/events"), doc = document } = {}) {
  let source = null;
  let retry = null;
  let watchdog = null;
  let failures = 0;
  let stopped = false;

  const drop = () => {
    clearTimeout(watchdog);
    if (!source) return;
    source.close();
    source = null;
    onStatus(false);
  };

  function fail() {
    drop();
    clearTimeout(retry);
    if (stopped || doc.hidden) return;
    retry = setTimeout(open, reconnectDelay(failures));
    failures += 1;
  }

  const beat = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(fail, SILENCE_MS);
  };

  function open() {
    clearTimeout(retry);
    if (stopped || source || doc.hidden) return;
    source = createSource();
    source.addEventListener("ready", () => {
      failures = 0;
      beat();
      onStatus(true);
      onChange(false); // catch up on anything missed while disconnected
    });
    source.addEventListener("changed", () => {
      beat();
      onChange(true);
    });
    source.addEventListener("ping", beat);
    // Reconnection is handled here: the built-in one gives up after an error status.
    source.onerror = fail;
    beat();
  }

  const visibility = () => {
    if (!doc.hidden) return open();
    clearTimeout(retry);
    drop();
  };

  doc.addEventListener("visibilitychange", visibility);
  open();
  return () => {
    stopped = true;
    clearTimeout(retry);
    doc.removeEventListener("visibilitychange", visibility);
    drop();
  };
}

/**
 * Calls `onChange(true)` when the server reports a change and `onChange(false)`
 * after (re)connecting. Returns whether the stream is up.
 */
export function useLive(enabled, onChange) {
  const handler = useRef(onChange);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    handler.current = onChange;
  });

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return undefined;
    return connectLive((pushed) => handler.current(pushed), setConnected);
  }, [enabled]);

  return enabled && connected;
}
