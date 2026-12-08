// Adaptive polling: jittered so thousands of phones do not ask at the same
// instant, paused while the tab is hidden, never overlapping, backing off on
// errors, retrying a failed read promptly, and fully cancelled on unmount.
import { useCallback, useEffect, useRef, useState } from "react";

const RETRY_MS = 5000;

/**
 * A failed read is retried soon even when the normal interval is long (live
 * pages only poll once a minute), then backs off up to that same minute.
 */
export const nextDelay = (interval, failures, random = Math.random()) => {
  const base = failures ? Math.min(Math.min(interval || RETRY_MS, RETRY_MS) * 2 ** (failures - 1), 60000) : interval;
  return base * (0.8 + random * 0.4);
};

/** Worth another try without being asked: the server was busy or unreachable. */
export const isTransient = (error) => Boolean(error) && (error.status === 0 || error.status === 429 || error.status >= 500);

/**
 * `load(signal, fresh)` fetches and applies data. It runs immediately, then
 * repeats while `interval` is a positive number. `fresh` is true after a pushed
 * change: the read must not be answered "unchanged".
 * `refresh` reloads now (after the user acted); `notify` reloads after a pushed
 * change without cancelling a request that is already on its way.
 */
export function usePoll(load, interval, key = "") {
  const loadRef = useRef(load);
  const intervalRef = useRef(interval);
  const kick = useRef(() => {});
  const nudge = useRef(() => {});
  const resume = useRef(() => {});
  const [error, setError] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [success, setSuccess] = useState(null); // { key, at } of the last good read

  useEffect(() => {
    loadRef.current = load;
    intervalRef.current = interval;
  });

  useEffect(() => {
    if (key === null) return undefined; // not ready yet
    let stopped = false;
    let timer = null;
    let recovery = null;
    let controller = null;
    let failures = 0;
    let busy = false;
    let again = false;
    let fresh = false;
    let lastError = null;
    let startedAt = 0;

    async function run() {
      clearTimeout(timer);
      controller?.abort();
      const current = new AbortController();
      controller = current;
      busy = true;
      again = false;
      startedAt = Date.now();
      const pushed = fresh;
      fresh = false;
      try {
        await loadRef.current(current.signal, pushed);
        if (current.signal.aborted) return;
        busy = false;
        failures = 0;
        lastError = null;
        setError(null);
        setLoaded(true);
        setSuccess({ key, at: Date.now() });
      } catch (err) {
        if (current.signal.aborted || stopped) return;
        busy = false;
        failures += 1;
        lastError = err;
        fresh = fresh || pushed; // the change we were told about is still unread
        setError(err);
        setLoaded(true);
      }
      // A change arrived while we were reading: read once more, shortly.
      if (again && !stopped) timer = setTimeout(run, 300);
      else schedule();
    }

    function schedule() {
      clearTimeout(timer);
      // A page that does not poll still recovers from a server restart or a busy spell.
      const retrying = failures > 0 && failures <= 6 && isTransient(lastError);
      if (stopped || document.hidden || (!intervalRef.current && !retrying)) return;
      timer = setTimeout(run, nextDelay(intervalRef.current, failures));
    }

    const visibility = () => { if (!document.hidden) run(); else clearTimeout(timer); };
    // Everyone on the campus network regains it together: spread them out.
    const online = () => {
      clearTimeout(recovery);
      recovery = setTimeout(() => { if (!document.hidden) run(); }, Math.random() * 3000);
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", online);
    kick.current = run;
    nudge.current = (pushed) => {
      fresh = fresh || pushed === true;
      if (document.hidden) return; // becoming visible reloads anyway
      if (busy) again = true;
      else run();
    };
    // After the interval changes: switching polling on fetches straight away,
    // unless that has only just happened.
    resume.current = (wasOff) => {
      if (busy) return; // a run in progress schedules itself
      if (wasOff && Date.now() - startedAt > 2000) run();
      else schedule();
    };
    run();

    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(recovery);
      controller?.abort();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", online);
    };
  }, [key]);

  // The new interval is only known after the render that follows a load, so
  // apply it then.
  const previous = useRef(interval);
  useEffect(() => {
    const before = previous.current;
    previous.current = interval;
    if (before !== interval) resume.current(!before);
  }, [interval]);

  const refresh = useCallback(() => kick.current(), []);
  const notify = useCallback((pushed) => nudge.current(pushed), []);
  const updatedAt = success?.key === key ? success.at : null;
  return { error, loaded, updatedAt, refresh, notify };
}
