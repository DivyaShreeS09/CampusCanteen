"use client";

import { useState } from "react";
import { api } from "./api";
import { usePoll } from "./poll";

/**
 * One counter's menu and the ordering status, refreshed together every 30 s
 * while the page is visible. The menu is revalidated by ETag, so an unchanged
 * refresh transfers almost nothing.
 */
export function useCounterMenu(counter) {
  const [menu, setMenu] = useState({ counter: null, items: [] });
  const [status, setStatus] = useState(null);

  const poll = usePoll(async (signal) => {
    const [items, ordering] = await Promise.all([
      api(`/api/menu?canteen=${counter}`, { signal }),
      api("/api/settings/ordering-status", { signal }),
    ]);
    setMenu({ counter, items });
    setStatus(ordering);
  }, 30000, counter);

  const loading = menu.counter !== counter;
  return {
    poll,
    loading,
    items: loading ? [] : menu.items,
    // A status that can no longer be checked is not shown as if it were current.
    state: poll.error ? undefined : status?.canteens?.[counter],
    status,
  };
}
