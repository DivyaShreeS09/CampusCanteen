"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { PageHead, Skeletons, OrderingBanner } from "@/components/ui";
import Freshness from "@/components/freshness";
import Icon from "@/components/icons";
import FoodCard from "@/components/menu/foodCard";
import { CartBar, SearchField, SectionChips } from "@/components/menu/filters";
import { useCounterMenu } from "@/lib/useCounterMenu";
import { useCartActions } from "@/lib/useCartActions";
import { useCanteen, selectCanteen } from "@/lib/cart";
import { CUSTOMER_COUNTERS, counterName } from "@/lib/brand";
import { filterMenu, filtersFromQuery, groupOf, groupsIn } from "@/lib/menu";

export default function StudentMenu() {
  const params = useSearchParams();
  const saved = useCanteen();
  const counter = CUSTOMER_COUNTERS.length === 1 ? CUSTOMER_COUNTERS[0] : saved;
  const { poll, loading, items, state, status } = useCounterMenu(counter);
  const cart = useCartActions(counter);

  const initial = filtersFromQuery(params.get("category"));
  const [group, setGroup] = useState(initial.group);
  const [vegOnly, setVegOnly] = useState(initial.vegOnly);
  const [search, setSearch] = useState(params.get("q") || "");
  const searchInput = useRef(null);

  // The header's search button lands here ready to type.
  const wantsSearch = params.get("focus") === "search";
  useEffect(() => {
    if (wantsSearch && counter) searchInput.current?.focus();
  }, [wantsSearch, counter]);

  const visible = useMemo(() => filterMenu(items, { group, vegOnly, search }), [items, group, vegOnly, search]);

  if (!counter) {
    return (
      <>
        <PageHead kicker="Menu" title="Choose Food Counter" sub="Each counter has its own menu, hours and cart." />
        <div className="counterCards">
          {CUSTOMER_COUNTERS.map((code) => (
            <button key={code} type="button" className="counterCard" onClick={() => selectCanteen(code)}>
              <Icon name="store" size={34} stroke={1.4} />
              <strong>{counterName(code)}</strong>
              <span>View menu <Icon name="arrow" size={16} /></span>
            </button>
          ))}
        </div>
      </>
    );
  }

  // A section that this counter does not have would leave an empty page.
  const switchCounter = (code) => {
    setGroup("all");
    selectCanteen(code);
  };

  const cards = (list) => (
    <div className="foodGrid">
      {list.map((item) => <FoodCard key={item._id} item={item} quantity={cart.quantities.get(item._id) || 0} onChange={cart.change} />)}
    </div>
  );

  return (
    <>
      <PageHead kicker="Menu" title={counterName(counter)} sub="Add what you like, then choose a pickup time. You pay after the counter accepts your order.">
        {CUSTOMER_COUNTERS.length > 1 && (
          <div className="segmented" role="group" aria-label="Choose Food Counter">
            {CUSTOMER_COUNTERS.map((code) => (
              <button key={code} type="button" aria-pressed={counter === code} onClick={() => switchCounter(code)}>{counterName(code)}</button>
            ))}
          </div>
        )}
      </PageHead>

      <OrderingBanner state={state} />
      {status?.scheduleInfo?.some((s) => s.group) && (
        <details className="serviceNotes">
          <summary>Service timings</summary>
          <ul>{status.scheduleInfo.filter((s) => s.group).map((s) => <li key={s.group}><strong>{s.group}:</strong> break {s.breakTime}; lunch {s.lunchTime}</li>)}</ul>
        </details>
      )}

      <div className="menuToolbar">
        <SearchField value={search} onChange={setSearch} inputRef={searchInput} />
        <SectionChips items={items} group={group} onGroup={setGroup} vegOnly={vegOnly} onVegOnly={setVegOnly} />
      </div>
      <div className="visuallyHidden" aria-live="polite">{cart.announcement}</div>

      <Freshness poll={poll} what="The menu and opening status" />
      {loading && !poll.error && <Skeletons count={6} height={300} label="Loading menu" grid />}

      {!loading && visible.length === 0 && (
        <div className="emptyState">
          <h3>{items.length ? "Nothing matches" : "Nothing on the menu right now"}</h3>
          <p>{items.length ? "Try a different search or section." : "Please check back shortly or choose another counter."}</p>
        </div>
      )}
      {!loading && visible.length > 0 && (group !== "all" || search || !groupsIn(visible).length
        ? cards(visible)
        : (
          <div className="menuSections">
            {groupsIn(visible).map(([key, label]) => {
              const inSection = visible.filter((item) => groupOf(item) === key);
              return (
                <section key={key} className={`menuSection span${Math.min(inSection.length, 4)}`}>
                  <h2>{label}</h2>
                  {cards(inSection)}
                </section>
              );
            })}
          </div>
        ))}

      <CartBar count={cart.count} total={cart.total} />
    </>
  );
}
