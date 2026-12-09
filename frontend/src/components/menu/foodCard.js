"use client";

import { useState } from "react";
import Image from "next/image";
import Icon from "@/components/icons";
import { DIET_LABEL, TAG_LABEL, dietOf } from "@/lib/menu";
import { rupees } from "@/lib/format";
import { photoFor } from "@/lib/photos";

// Where the dish sits in the tall photographs, so the card crop keeps it.
const FOCUS = {
  "/menu/Veg fried rice.png": "50% 74%",
  "/menu/Tea.png": "50% 66%",
  "/menu/Masala channa.png": "50% 44%",
  "/menu/lemon juice.png": "50% 52%",
};

export function MenuImage({ item }) {
  const [failed, setFailed] = useState(null); // the address that did not load
  const src = item.image || photoFor(item.name);
  if (!src || failed === src) {
    return <div className="foodPhoto foodPhotoEmpty" role="img" aria-label={`No photograph of ${item.name}`}><Icon name="plate" size={44} stroke={1.2} /></div>;
  }
  return (
    <Image
      src={src}
      alt={item.name}
      width={600}
      height={450}
      sizes="(max-width: 600px) 92vw, (max-width: 1100px) 45vw, 330px"
      // Remote images are served as they are: no allowlist of hosts to maintain.
      unoptimized={src.startsWith("http")}
      onError={() => setFailed(src)}
      className="foodPhoto"
      style={FOCUS[src] ? { objectPosition: FOCUS[src] } : undefined}
    />
  );
}

/** The photo, name, price and diet mark, shared by the customer and staff menus. */
export function FoodFrame({ item, className = "", badge, note, children }) {
  const diet = dietOf(item); // a mark appears only where staff recorded one
  return (
    <article className={`foodCard ${className}`}>
      <div className="foodMedia">
        <MenuImage item={item} />
        {badge}
      </div>
      <div className="foodBody">
        <div className="foodHeaderRow">
          <h3 className="foodName">{item.name}</h3>
          <div className="foodPrice">{rupees(item.pricePaise)}</div>
        </div>
        {(diet || note) && (
          <div className="foodMeta">
            {diet && <span className={`dietMark ${diet}`} aria-hidden="true" />}
            <span>{[diet && DIET_LABEL[diet], note].filter(Boolean).join(" · ")}</span>
          </div>
        )}
        {item.description && <p className="foodDesc">{item.description}</p>}
        {children}
      </div>
    </article>
  );
}

export default function FoodCard({ item, quantity, onChange }) {
  const badge = item.soldOut
    ? <span className="foodTag foodTag-SOLD_OUT">Sold out</span>
    : TAG_LABEL[item.tag] && <span className={`foodTag foodTag-${item.tag}`}>{TAG_LABEL[item.tag]}</span>;

  return (
    <FoodFrame item={item} className={item.soldOut ? "soldOut" : ""} badge={badge}>
      {onChange && <div className="foodActions">
        {quantity > 0 ? (
          <div className="stepper">
            <button type="button" onClick={() => onChange(item, -1)} aria-label={`Remove one ${item.name}`}><Icon name="minus" size={18} /></button>
            <span key={quantity} className="qtyTag">{quantity}</span>
            <button type="button" onClick={() => onChange(item, 1)} disabled={item.soldOut} aria-label={`Add one more ${item.name}`}><Icon name="plus" size={18} /></button>
          </div>
        ) : (
          <button type="button" className="addButton" onClick={() => onChange(item, 1)} disabled={item.soldOut} aria-label={item.soldOut ? `Sold out: ${item.name}` : `Add ${item.name}`}>
            <Icon name="plus" size={18} />{item.soldOut ? "Sold out" : "Add"}
          </button>
        )}
      </div>}
    </FoodFrame>
  );
}
