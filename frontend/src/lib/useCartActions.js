"use client";

import { useMemo, useState } from "react";
import { changeQuantity, readCart, selectCanteen, totalPaise, useCart, writeCart } from "./cart";
import { counterName } from "./brand";
import { useSession } from "./session";

/** The cart of one counter, as shown on menu cards and the cart bar. */
export function useCartActions(counter) {
  const { user } = useSession();
  const owner = user?.role === "student" ? user.id : null;
  const cart = useCart(owner, counter);
  const [announcement, setAnnouncement] = useState("");

  const quantities = useMemo(() => new Map(cart.map((l) => [l.menuItemId, l.quantity])), [cart]);

  function change(item, delta) {
    const line = { menuItemId: item._id, name: item.name, pricePaise: item.pricePaise };
    selectCanteen(counter); // checkout opens on the cart that was just changed
    writeCart(owner, counter, changeQuantity(readCart(owner, counter), line, delta));
    setAnnouncement(delta > 0 ? `${item.name} added to your ${counterName(counter)} cart.` : `${item.name} removed.`);
  }

  return {
    change,
    quantities,
    announcement,
    count: cart.reduce((sum, l) => sum + l.quantity, 0),
    total: totalPaise(cart),
  };
}
