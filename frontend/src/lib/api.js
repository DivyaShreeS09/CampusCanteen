// Same-origin API client: cookies + CSRF header, timeouts, de-duplicated and
// conditional reads, and one safe retry when the server is busy or waking.
export class ApiError extends Error {
  constructor(message, status, code, details) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// Countdowns follow the server's clock, not the device's, which may be wrong.
let clockOffset = 0;
export const serverNow = () => Date.now() + clockOffset;

let csrfToken = null;
let onUnauthenticated = () => {};
export const setCsrfToken = (token) => { csrfToken = token || null; };
export const setUnauthenticatedHandler = (handler) => { onUnauthenticated = handler; };

// What each conditional read last returned, so "304 not modified" can reuse it.
const versions = new Map();
export const clearCache = () => versions.clear();

const inFlight = new Map();
const RETRYABLE = new Set([502, 503, 504]);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function send(path, { method, body, headers, signal, timeout, key, fresh }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeout);
  const known = key && versions.get(key);
  try {
    const res = await fetch(path, {
      method,
      credentials: "same-origin",
      signal: controller.signal,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(method !== "GET" && csrfToken ? { "X-CSRF-Token": csrfToken } : {}),
        // After a pushed change, ask for the data itself: with several servers,
        // the one answering may not have noticed the change yet.
        ...(fresh ? { "X-Refresh": "1" } : known ? { "If-None-Match": known.etag } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sentAt = Date.parse(res.headers.get("date"));
    // The header drops the fraction of a second. Assume the latest it can mean, so a
    // countdown never promises more time than the server will give.
    if (sentAt) clockOffset = sentAt + 999 - Date.now();
    if (known && res.status === 304) return known.data;
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) {
      const error = new ApiError(data?.message || "Something went wrong. Please try again.", res.status, data?.code, data?.details);
      error.retryAfter = Number(res.headers.get("retry-after")) || 0;
      throw error;
    }
    const etag = key && res.headers.get("etag");
    if (etag) versions.set(key, { etag, data });
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (signal?.aborted) throw err; // the caller cancelled; not an error to show
    throw new ApiError("Could not reach the server. Check your connection and try again.", 0, "NETWORK");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/**
 * `conditional` (true, or a name when the URL changes between calls) asks the
 * server to answer "unchanged" cheaply when the data has not moved. `fresh`
 * skips that for a read prompted by a pushed change.
 */
export function api(path, { method = "GET", body, headers, signal, timeout = 20000, conditional, fresh = false } = {}) {
  const key = method === "GET" && conditional ? (conditional === true ? path : conditional) : null;
  const options = { method, body, headers, signal, timeout, key, fresh };
  const background = Boolean(key && versions.has(key));

  const worthRetrying = (err) => {
    if (signal?.aborted) return false;
    // Refused before it was processed, so even a change is safe to send again.
    if (err.code === "OVERLOADED") return !background;
    // Other writes are never replayed; background refreshes just wait their turn.
    return method === "GET" && !background && (RETRYABLE.has(err.status) || err.code === "NETWORK");
  };

  const run = async () => {
    // After our own change, nothing remembered can be trusted.
    if (method !== "GET") versions.clear();
    try {
      try {
        return await send(path, options);
      } catch (err) {
        if (!worthRetrying(err)) throw err;
        await wait(Math.min(err.retryAfter || 0, 5) * 1000 + 500 + Math.random() * 1500);
        return await send(path, options);
      }
    } catch (err) {
      if (err.status === 401 && err.code === "UNAUTHENTICATED") onUnauthenticated();
      throw err;
    }
  };

  if (method !== "GET" || signal) return run();
  if (!inFlight.has(path)) inFlight.set(path, run().finally(() => inFlight.delete(path)));
  return inFlight.get(path);
}
