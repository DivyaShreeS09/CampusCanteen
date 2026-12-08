"use client";

import Link from "next/link";
import Icon from "@/components/icons";
import { CUSTOMER_COUNTERS, counterName } from "@/lib/brand";
import { groupsIn } from "@/lib/menu";
import { rupees } from "@/lib/format";

/** Hidden when there is only one counter to choose. */
export function CounterSelect({ value, onChange }) {
  if (CUSTOMER_COUNTERS.length < 2) return null;
  return (
    <label className="counterSelect">
      <Icon name="store" />
      <span className="counterSelectLabel">Choose Food Counter</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {CUSTOMER_COUNTERS.map((code) => <option key={code} value={code}>{counterName(code)}</option>)}
      </select>
    </label>
  );
}

/** Section chips for the sections this menu has, plus a vegetarian-only switch. */
export function SectionChips({ items, group, onGroup, vegOnly, onVegOnly }) {
  const sections = groupsIn(items);
  return (
    <div className="chipBar">
      <div className="chipScroll" role="group" aria-label="Menu sections" tabIndex={0}>
        {[["all", "All"], ...(sections.length > 1 ? sections : [])].map(([key, label]) => (
          <button key={key} type="button" aria-pressed={group === key} className="chip" onClick={() => onGroup(key)}>{label}</button>
        ))}
      </div>
      {onVegOnly && (
        <button type="button" aria-pressed={vegOnly} className="chip chipVeg" onClick={() => onVegOnly(!vegOnly)}>
          <Icon name="leaf" size={16} />Veg only
        </button>
      )}
    </div>
  );
}

export function SearchField({ value, onChange, inputRef, label = "Search menu", children }) {
  return (
    <div className="searchField">
      <Icon name="search" />
      <input ref={inputRef} type="search" aria-label={label} placeholder="Search for dosa, biryani, tea…" maxLength={60}
        value={value} onChange={(e) => onChange(e.target.value)} />
      {children}
    </div>
  );
}

/** Stays in reach while browsing once something has been added. */
export function CartBar({ count, total }) {
  if (!count) return null;
  return (
    <div className="cartBar">
      <strong>{count} item{count > 1 ? "s" : ""} · {rupees(total)}</strong>
      <Link href="/checkout" className="btn btn-primary">Review order <Icon name="arrow" size={18} /></Link>
    </div>
  );
}
