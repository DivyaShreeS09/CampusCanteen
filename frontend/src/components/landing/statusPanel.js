"use client";

import Icon from "@/components/icons";
import { CUSTOMER_COUNTERS, counterName } from "@/lib/brand";
import { describeOrdering } from "@/lib/ordering";

const Row = ({ icon, label, children }) => (
  <div className="statusRow">
    <Icon name={icon} />
    <div>
      <div className="statusLabel">{label}</div>
      <div className="statusValue">{children}</div>
    </div>
  </div>
);

/** What the server says right now about the selected counter. */
export default function StatusPanel({ counter, onCounter, state, checking }) {
  const info = describeOrdering(state);
  const pending = checking && !state;

  return (
    <aside className={`statusPanel ${pending ? "unknown" : info.tone}`} aria-label="Ordering status">
      <p className="statusTitle" role="status">
        <span className="statusDot" />
        {pending ? "Checking ordering status…" : info.title}
      </p>

      {CUSTOMER_COUNTERS.length > 1 ? (
        <label className="statusRow statusCounter">
          <Icon name="store" />
          <span className="visuallyHidden">Counter shown in this panel</span>
          <select value={counter} onChange={(e) => onCounter(e.target.value)}>
            {CUSTOMER_COUNTERS.map((code) => <option key={code} value={code}>{counterName(code)}</option>)}
          </select>
        </label>
      ) : (
        <Row icon="store" label="Food counter">{counterName(counter)}</Row>
      )}

      {!pending && info.tone === "unknown" && <p className="statusNote">{info.note}</p>}

      {state && (
        <>
          <Row icon="clock" label="Today's ordering hours (IST)">
            {info.hours.length ? info.hours.map((h) => <div key={h}>{h}</div>) : "No scheduled hours today"}
          </Row>
          {info.window && <Row icon="pot" label="Current ordering window">{info.window.label || info.window.range}</Row>}
          {info.tone !== "open" && info.nextOpening && <Row icon="arrow" label="Next opening">{info.nextOpening}</Row>}
          {(info.note || info.message) && <p className="statusNote">{[info.note, info.message].filter(Boolean).join(" ")}</p>}
        </>
      )}
    </aside>
  );
}
