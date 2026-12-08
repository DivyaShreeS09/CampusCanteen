"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import Layout from "@/components/layout";
import Icon from "@/components/icons";
import Freshness from "@/components/freshness";
import { Skeletons } from "@/components/ui";
import HeroStage from "@/components/landing/heroStage";
import StatusPanel from "@/components/landing/statusPanel";
import Journey from "@/components/landing/journey";
import FoodCard from "@/components/menu/foodCard";
import { CartBar, CounterSelect, SearchField, SectionChips } from "@/components/menu/filters";
import { useCounterMenu } from "@/lib/useCounterMenu";
import { useCartActions } from "@/lib/useCartActions";
import { useCanteen, selectCanteen } from "@/lib/cart";
import { useSession } from "@/lib/session";
import { CUSTOMER_COUNTERS } from "@/lib/brand";
import { filterMenu, highlights } from "@/lib/menu";
import { describeOrdering } from "@/lib/ordering";
import "@/styles/landing.css";

export default function HomePage() {
  const router = useRouter();
  const { user } = useSession();
  const saved = useCanteen();
  const counter = CUSTOMER_COUNTERS.includes(saved) ? saved : CUSTOMER_COUNTERS[0];
  const { poll, loading, items, state } = useCounterMenu(counter);
  const cart = useCartActions(counter);
  const [group, setGroup] = useState("all");
  const [query, setQuery] = useState("");

  const isStaff = user?.role === "staff" || user?.role === "admin";
  const info = describeOrdering(state);
  const unavailable = state && !state.open;
  const featured = useMemo(() => highlights(filterMenu(items, { group })), [items, group]);

  const chooseCounter = (code) => {
    setGroup("all");
    selectCanteen(code); // each counter keeps its own cart
  };

  function search(e) {
    e.preventDefault();
    router.push(query.trim() ? `/menu?q=${encodeURIComponent(query.trim())}` : "/menu");
  }

  return (
    <Layout variant="landing">
      <HeroStage>
        <div className="heroContent">
          <div className="heroCopy">
            <h1 id="hero-title">
              <span className="heroLine">Order Ahead.</span>
              <span className="heroLine heroAccent">
                Skip the Queue.
                <svg viewBox="0 0 300 16" preserveAspectRatio="none" aria-hidden="true"><path d="M3 11C70 4 180 3 297 8" /></svg>
              </span>
            </h1>
            <p>Order your favourites, pay after confirmation and collect when ready.</p>
            <Link href={isStaff ? "/staff/orders" : "/menu"} className="heroCta">
              <Icon name="plate" />
              {isStaff ? "Open Staff Panel" : unavailable ? "Browse the Menu" : "Order Now"}
              <Icon name="arrow" />
            </Link>
            {unavailable && !isStaff && (
              <p className="heroClosed">{info.title}: {state.reason}{info.nextOpening ? ` Next opening: ${info.nextOpening}.` : ""}</p>
            )}
          </div>
          <StatusPanel counter={counter} onCounter={chooseCounter} state={state} checking={!poll.error} />
        </div>
      </HeroStage>

      <Journey />

      <div className="landingMenu">
        <div className="landingToolbar">
          <CounterSelect value={counter} onChange={chooseCounter} />
          <form onSubmit={search} role="search">
            <SearchField value={query} onChange={setQuery} label="Search the menu">
              <button type="submit" className="searchGo" aria-label="Search"><Icon name="arrow" size={18} /></button>
            </SearchField>
          </form>
        </div>
        <SectionChips items={items} group={group} onGroup={setGroup} />

        <div className="exploreHead">
          <h2>Explore the Menu</h2>
          <Link href={group === "all" ? "/menu" : `/menu?category=${group}`}>View full menu <Icon name="arrow" size={18} /></Link>
        </div>

        <div className="visuallyHidden" aria-live="polite">{cart.announcement}</div>
        <Freshness poll={poll} what="The menu and opening status" />
        {loading && !poll.error && <Skeletons count={4} height={300} label="Loading menu" grid />}
        {!loading && featured.length === 0 && (
          <div className="emptyState">
            <h3>Nothing available here right now</h3>
            <p>Open the full menu or choose another counter.</p>
          </div>
        )}
        {!loading && featured.length > 0 && (
          <div className="foodGrid">
            {featured.map((item) => (
              <FoodCard key={item._id} item={item} quantity={cart.quantities.get(item._id) || 0} onChange={isStaff ? undefined : cart.change} />
            ))}
          </div>
        )}
        {!isStaff && <CartBar count={cart.count} total={cart.total} />}
      </div>
    </Layout>
  );
}
