// Decides whether what is on screen can still be presented as current.

/** Live updates reconnect by design every few minutes; only a longer gap is worth saying. */
export const LIVE_GRACE_MS = 8000;

/**
 * "offline"      the device has no network
 * "stale"        the last read failed, or none has succeeded for longer than `maxAgeMs`
 * "disconnected" reads work, but changes are no longer being pushed
 * "current"      nothing to warn about
 *
 * `maxAgeMs` is 0 for data that is not expected to refresh. `liveDownSince` is
 * null unless the page expects pushed updates and is not getting them.
 */
export function freshness({ online = true, failed = false, updatedAt = null, maxAgeMs = 0, liveDownSince = null, now = Date.now() }) {
  if (!online) return "offline";
  if (failed) return "stale";
  if (maxAgeMs > 0 && updatedAt && now - updatedAt > maxAgeMs) return "stale";
  if (liveDownSince !== null && now - liveDownSince >= LIVE_GRACE_MS) return "disconnected";
  return "current";
}
