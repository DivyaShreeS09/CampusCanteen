"use client";

import { useEffect, useRef } from "react";
import Icon from "@/components/icons";
import { describeOrdering } from "@/lib/ordering";

export function Notice({ tone = "error", children }) {
  if (!children) return null;
  return (
    <div className={`notice notice-${tone}`} role={tone === "error" ? "alert" : "status"}>
      {children}
    </div>
  );
}

export function Skeletons({ count = 3, height = 110, label = "Loading", grid = false }) {
  return (
    <div className={grid ? "foodGrid" : "skeletonStack"} role="status" aria-label={label}>
      {Array.from({ length: count }, (_, i) => <div key={i} className="skeletonBlock" style={{ height }} />)}
    </div>
  );
}

export function PageHead({ kicker, title, sub, children }) {
  return (
    <div className="pageHead">
      <div>
        <div className="menuKicker">{kicker}</div>
        <h1 className="sectionHeading">{title}</h1>
        {sub && <p className="sectionSub">{sub}</p>}
      </div>
      {children && <div className="pageHeadActions">{children}</div>}
    </div>
  );
}

/** Native modal dialog: focus trapping and Escape come from the browser. */
export function Dialog({ title, onClose, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog ref={ref} className="appDialog" aria-label={title} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <div className="appDialogHead">
        <h2>{title}</h2>
        <button type="button" className="iconBtn" onClick={onClose} aria-label="Close"><Icon name="close" size={18} /></button>
      </div>
      {children}
    </dialog>
  );
}

export function Field({ label, hint, children }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function OrderingBanner({ state }) {
  if (!state) return null;
  const info = describeOrdering(state);
  return (
    <div className={`orderingBanner ${info.tone}`} role="status">
      <strong><span className="statusDot" />{info.tone === "open" ? "Ordering is open" : info.tone === "paused" ? "Ordering is temporarily paused" : "Ordering is closed"}</strong>
      {!state.open && <span>{state.reason} {state.message}</span>}
      {!state.open && info.nextOpening && <span>Next opening: {info.nextOpening}.</span>}
      {!state.open && info.hours.length > 0 && <span>Today&apos;s hours (IST): {info.hours.join(", ")}</span>}
      {!state.open && <span>You can still browse the menu.</span>}
    </div>
  );
}
