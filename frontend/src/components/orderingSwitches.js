"use client";

import { useState } from "react";
import { Notice } from "@/components/ui";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/poll";
import { can, canteensOf } from "@/lib/session";
import { counterName } from "@/lib/brand";

const MODES = [
  { key: "AUTO", label: "Auto" },
  { key: "OPEN", label: "Open" },
  { key: "CLOSED", label: "Closed" },
];

function Switch({ title, mode, state, hint, disabled, onSave }) {
  const [message, setMessage] = useState("");
  return (
    <fieldset className="switchCard" disabled={disabled}>
      <legend>{title}</legend>
      {state}
      <div className="row" role="group" aria-label={`${title} ordering mode`}>
        {MODES.map((m) => (
          <button key={m.key} type="button" aria-pressed={mode === m.key}
            className={`btn btn-small ${mode !== m.key ? "" : m.key === "CLOSED" ? "toggleOff" : "toggleOn"}`}
            onClick={() => mode !== m.key && onSave({ mode: m.key })}>
            {m.label}
          </button>
        ))}
      </div>
      <form className="row" onSubmit={async (e) => { e.preventDefault(); if (await onSave({ message })) setMessage(""); }}>
        <input className="input" aria-label={`${title} message for customers`} placeholder="Message for customers" maxLength={200}
          value={message} onChange={(e) => setMessage(e.target.value)} />
        <button className="btn btn-small">{message ? "Save" : "Clear"}</button>
      </form>
      {hint && <small className="switchHint">{hint}</small>}
    </fieldset>
  );
}

/** The global and per-canteen switches. The screen shows only what the server confirmed. */
export default function OrderingSwitches({ user }) {
  const [settings, setSettings] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const poll = usePoll(async (signal) => {
    setSettings(await api("/api/staff/settings", { signal }));
  }, 30000);

  if (!settings) return poll.error ? <Notice>{poll.error.message}</Notice> : null;

  const mine = canteensOf(user);
  const allowed = can(user, "ordering:control");

  async function save(body) {
    setBusy(true);
    setError("");
    try {
      setSettings(await api("/api/staff/settings/ordering", { method: "PUT", body }));
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-labelledby="switches-title">
      <h2 id="switches-title">Online ordering</h2>
      <Notice>{error}</Notice>
      {poll.error && <Notice tone="warning">{poll.error.message} These switches may be out of date.</Notice>}
      <div className="switchGrid">
        {mine.length === 2 && (
          <Switch title="All counters" mode={settings.overrideMode} disabled={busy || !allowed}
            state={<div className={`switchState ${settings.open ? "on" : "off"}`}>{settings.open ? "Accepting orders" : "Not accepting orders"}</div>}
            hint={settings.message ? `Current message: ${settings.message}` : "Closed here closes both counters."}
            onSave={(change) => save({ global: change })} />
        )}
        {mine.map((c) => {
          const state = settings.canteens[c];
          return (
            <Switch key={c} title={counterName(c)} mode={state.mode} disabled={busy || !allowed}
              state={<div className={`switchState ${state.open ? "on" : "off"}`}>{state.open ? "OPEN now" : "CLOSED now"}</div>}
              hint={state.reason || state.message || (state.forced ? "Forced open, ignoring the schedule." : "Following the schedule.")}
              onSave={(change) => save({ canteens: { [c]: change } })} />
          );
        })}
      </div>
      {!allowed && <p className="sectionSub small">You can view these switches but not change them.</p>}
    </section>
  );
}
