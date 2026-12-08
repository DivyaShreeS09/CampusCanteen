"use client";

import { useState } from "react";
import Layout from "@/components/layout";
import OrderingSwitches from "@/components/orderingSwitches";
import { CanteenSelect, DayChecks, dayNames, ALL_DAYS } from "@/components/scheduleFields";
import { Notice, PageHead, Skeletons, Field } from "@/components/ui";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/poll";
import { useRequireRole, can, canteensOf } from "@/lib/session";
import { istDateTime } from "@/lib/format";
import { fromIstInput } from "@/lib/istInput";
import { counterName, scopeName } from "@/lib/brand";

const mayChange = (user, scope) => {
  const mine = canteensOf(user);
  return can(user, "schedule:manage") && (scope === "ALL" ? mine.length === 2 : mine.includes(scope));
};

/** A table of schedule entries with a form that appends one. */
function EntryList({ title, hint, columns, entries, user, busy, empty, onSave, initial, fields }) {
  const [draft, setDraft] = useState(initial);
  const manage = can(user, "schedule:manage");
  // Someone assigned to one canteen replaces only that canteen's entries.
  const editable = entries.filter((e) => mayChange(user, e.canteen));
  const set = (key, value) => setDraft((d) => ({ ...d, [key]: value }));

  async function add(e) {
    e.preventDefault();
    if (await onSave([...editable, fields.toEntry(draft)])) setDraft(initial);
  }

  return (
    <section className="panel">
      <h2>{title}</h2>
      {hint && <p className="sectionSub small">{hint}</p>}
      {entries.length === 0 ? <p>{empty}</p> : (
        <div className="tableWrap" tabIndex={0} role="region" aria-label={title}>
          <table className="dataTable">
            <thead><tr>{columns.map(([label]) => <th key={label}>{label}</th>)}<th><span className="visuallyHidden">Actions</span></th></tr></thead>
            <tbody>
              {entries.map((entry, index) => (
                <tr key={index}>
                  {columns.map(([label, render]) => <td key={label}>{render(entry)}</td>)}
                  <td>
                    {mayChange(user, entry.canteen) && (
                      <button type="button" className="btn btn-small btn-danger" disabled={busy} aria-label={`Remove ${title} entry ${index + 1}`}
                        onClick={() => window.confirm("Remove this entry?") && onSave(editable.filter((e) => e !== entry))}>
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {manage && (
        <form className="formGrid spaced" onSubmit={add}>
          {fields.render(draft, set)}
          <Field label="Applies to"><CanteenSelect user={user} value={draft.canteen} onChange={(v) => set("canteen", v)} /></Field>
          <button className="btn btn-primary" disabled={busy || !mayChange(user, draft.canteen)}>Add</button>
        </form>
      )}
    </section>
  );
}

function Slots({ user }) {
  const mine = canteensOf(user);
  const [slots, setSlots] = useState(null);
  const [draft, setDraft] = useState({ time: "", canteen: mine.length === 2 ? "ALL" : mine[0], days: ALL_DAYS });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const poll = usePoll(async (signal) => setSlots(await api("/api/staff/slots", { signal })), 0);

  async function run(work) {
    setBusy(true);
    setError("");
    try {
      await work();
      setSlots(await api("/api/staff/slots"));
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(e) {
    e.preventDefault();
    if (!draft.days.length) return setError("Choose at least one day.");
    if (await run(() => api("/api/staff/slots", { method: "POST", body: draft }))) setDraft((d) => ({ ...d, time: "" }));
  }

  return (
    <section className="panel">
      <h2>Pickup slots</h2>
      <p className="sectionSub small">Slots have no order limit. Customers only see active slots that are still ahead today (IST).</p>
      <Notice>{error || poll.error?.message}</Notice>
      {!slots ? <Skeletons count={1} height={120} /> : (
        <div className="tableWrap" tabIndex={0} role="region" aria-label="Pickup slots">
          <table className="dataTable">
            <thead><tr><th>Time</th><th>Counter</th><th>Days</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {slots.map((slot) => (
                <tr key={slot._id}>
                  <th scope="row">{slot.time}</th>
                  <td>{scopeName(slot.canteen)}</td>
                  <td>{dayNames(slot.days)}</td>
                  <td>{slot.active ? "Active" : "Off"}</td>
                  <td>
                    {mayChange(user, slot.canteen) && (
                      <div className="row">
                        <button type="button" className="btn btn-small" disabled={busy} aria-label={`${slot.active ? "Turn off" : "Turn on"} ${slot.time} ${scopeName(slot.canteen)}`}
                          onClick={() => run(() => api(`/api/staff/slots/${slot._id}`, { method: "PATCH", body: { active: !slot.active } }))}>
                          {slot.active ? "Turn off" : "Turn on"}
                        </button>
                        <button type="button" className="btn btn-small btn-danger" disabled={busy} aria-label={`Delete ${slot.time} ${scopeName(slot.canteen)}`}
                          onClick={() => window.confirm(`Delete the ${slot.time} slot? Past orders keep their time.`) && run(() => api(`/api/staff/slots/${slot._id}`, { method: "DELETE" }))}>
                          Delete
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {can(user, "schedule:manage") && (
        <form className="formStack spaced" onSubmit={add}>
          <div className="formGrid">
            <Field label="Time (IST)"><input type="time" required value={draft.time} onChange={(e) => setDraft((d) => ({ ...d, time: e.target.value }))} /></Field>
            <Field label="Applies to"><CanteenSelect user={user} value={draft.canteen} onChange={(canteen) => setDraft((d) => ({ ...d, canteen }))} /></Field>
          </div>
          <DayChecks legend="Days" value={draft.days} onChange={(days) => setDraft((d) => ({ ...d, days }))} />
          <div><button className="btn btn-primary" disabled={busy}>Add slot</button></div>
        </form>
      )}
    </section>
  );
}

function ScheduleInfo({ rows, editable, busy, onSave }) {
  const [draft, setDraft] = useState(rows);
  const set = (index, key, value) => setDraft((d) => d.map((r, i) => (i === index ? { ...r, [key]: value } : r)));
  return (
    <section className="panel">
      <h2>Service timings</h2>
      <p className="sectionSub small">Optional notes shown to customers, for information only. Nobody is restricted by them.</p>
      <form className="formStack" onSubmit={(e) => { e.preventDefault(); onSave(draft.filter((r) => r.group.trim())); }}>
        {draft.length === 0 && <p>No timings added.</p>}
        {draft.map((row, i) => (
          <div className="formGrid" key={i}>
            {[["group", "Who"], ["breakTime", "Break"], ["lunchTime", "Lunch"]].map(([key, label]) => (
              <Field key={key} label={label}><input maxLength={120} disabled={!editable} value={row[key]} onChange={(e) => set(i, key, e.target.value)} /></Field>
            ))}
            {editable && <button type="button" className="btn btn-small btn-danger" aria-label={`Remove timing ${i + 1}`} onClick={() => setDraft((d) => d.filter((_, n) => n !== i))}>Remove</button>}
          </div>
        ))}
        {editable && (
          <div className="row">
            <button type="button" className="btn" disabled={draft.length >= 10} onClick={() => setDraft((d) => [...d, { group: "", breakTime: "", lunchTime: "" }])}>Add timing</button>
            <button className="btn btn-primary" disabled={busy}>Save timings</button>
          </div>
        )}
      </form>
    </section>
  );
}

function Settings({ user }) {
  const mine = canteensOf(user);
  const scope = mine.length === 2 ? "ALL" : mine[0];
  const [schedule, setSchedule] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const poll = usePoll(async (signal) => setSchedule((await api("/api/staff/settings", { signal })).schedule), 0);

  async function save(body) {
    setBusy(true);
    setError("");
    setSaved("");
    try {
      setSchedule((await api("/api/staff/settings/schedule", { method: "PUT", body })).schedule);
      setSaved("Schedule saved.");
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (!schedule) return poll.error ? <Notice>{poll.error.message}</Notice> : <Skeletons count={3} height={180} />;

  const shared = { user, busy };
  return (
    <>
      <OrderingSwitches user={user} />
      <div className="stickyNotices" aria-live="polite">
        <Notice>{error}</Notice>
        <Notice tone="success">{saved}</Notice>
      </div>
      {!can(user, "schedule:manage") && <Notice tone="info">You can view the schedule but not change it.</Notice>}

      <EntryList {...shared} title="Ordering windows" empty="No windows: ordering stays closed unless a switch is set to Open."
        hint="When switches are on Auto, orders are accepted only inside these times (IST)."
        entries={schedule.windows} onSave={(windows) => save({ windows })}
        initial={{ canteen: scope, start: "", end: "", label: "", days: ALL_DAYS }}
        columns={[["Hours", (w) => `${w.start}–${w.end}`], ["Days", (w) => dayNames(w.days)], ["Counter", (w) => scopeName(w.canteen)], ["Label", (w) => w.label || "—"]]}
        fields={{
          toEntry: (d) => ({ canteen: d.canteen, days: d.days, start: d.start, end: d.end, label: d.label.trim() }),
          render: (d, set) => (
            <>
              <Field label="Opens"><input type="time" required value={d.start} onChange={(e) => set("start", e.target.value)} /></Field>
              <Field label="Closes"><input type="time" required value={d.end} onChange={(e) => set("end", e.target.value)} /></Field>
              <Field label="Label"><input maxLength={120} value={d.label} onChange={(e) => set("label", e.target.value)} /></Field>
              <DayChecks legend="Window days" value={d.days} onChange={(v) => set("days", v)} />
            </>
          ),
        }} />

      <section className="panel">
        <h2>Operating days</h2>
        {mine.map((c) => (
          <DayChecks key={c} legend={counterName(c)} value={schedule.operatingDays[c]} disabled={busy || !mayChange(user, c)}
            onChange={(days) => save({ operatingDays: { [c]: days } })} />
        ))}
      </section>

      <EntryList {...shared} title="Holidays" empty="No holidays added." entries={schedule.holidays} onSave={(holidays) => save({ holidays })}
        initial={{ canteen: scope, date: "", reason: "" }}
        columns={[["Date", (h) => h.date], ["Counter", (h) => scopeName(h.canteen)], ["Reason", (h) => h.reason || "—"]]}
        fields={{
          toEntry: (d) => ({ canteen: d.canteen, date: d.date, reason: d.reason.trim() }),
          render: (d, set) => (
            <>
              <Field label="Holiday date"><input type="date" required value={d.date} onChange={(e) => set("date", e.target.value)} /></Field>
              <Field label="Holiday reason"><input maxLength={120} value={d.reason} onChange={(e) => set("reason", e.target.value)} /></Field>
            </>
          ),
        }} />

      <EntryList {...shared} title="Temporary closures" empty="No closures planned." entries={schedule.closures} onSave={(closures) => save({ closures })}
        initial={{ canteen: scope, from: "", to: "", reason: "" }}
        columns={[["From", (c) => istDateTime(c.from)], ["Until", (c) => istDateTime(c.to)], ["Counter", (c) => scopeName(c.canteen)], ["Reason", (c) => c.reason || "—"]]}
        fields={{
          toEntry: (d) => ({ canteen: d.canteen, from: fromIstInput(d.from), to: fromIstInput(d.to), reason: d.reason.trim() }),
          render: (d, set) => (
            <>
              <Field label="From (IST)"><input type="datetime-local" required value={d.from} onChange={(e) => set("from", e.target.value)} /></Field>
              <Field label="Until (IST)"><input type="datetime-local" required value={d.to} onChange={(e) => set("to", e.target.value)} /></Field>
              <Field label="Closure reason"><input maxLength={120} value={d.reason} onChange={(e) => set("reason", e.target.value)} /></Field>
            </>
          ),
        }} />

      <Slots user={user} />

      <ScheduleInfo key={JSON.stringify(schedule.scheduleInfo)} rows={schedule.scheduleInfo} busy={busy}
        editable={mayChange(user, "ALL")} onSave={(scheduleInfo) => save({ scheduleInfo: scheduleInfo.map(({ group, breakTime, lunchTime }) => ({ group, breakTime, lunchTime })) })} />
    </>
  );
}

export default function StaffSettingsPage() {
  const user = useRequireRole("staff", "admin");
  return (
    <Layout>
      <PageHead kicker="Staff panel" title="Schedule & slots" sub="Opening hours, holidays, closures and pickup slots. All times are Asia/Kolkata." />
      {user ? <Settings user={user} /> : <Skeletons label="Loading" />}
    </Layout>
  );
}
