"use client";

import { useState } from "react";
import Layout from "@/components/layout";
import { Notice, PageHead, Skeletons, Field, Dialog } from "@/components/ui";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/poll";
import { useRequireRole } from "@/lib/session";
import { istDateTime } from "@/lib/format";
import { counterName } from "@/lib/brand";

const CANTEENS = ["MAIN", "SCAS"];
const PERMISSION_LABEL = {
  "orders:manage": "Manage orders",
  "menu:manage": "Manage menu",
  "ordering:control": "Open / close ordering",
  "schedule:manage": "Edit schedule and slots",
  "refunds:issue": "Issue refunds",
};
const DEFAULT_PERMISSIONS = ["orders:manage", "menu:manage", "ordering:control"];
const NEW_STAFF = { staffId: "", name: "", canteens: ["MAIN"], permissions: DEFAULT_PERMISSIONS };

function Checks({ legend, options, value, onChange }) {
  return (
    <fieldset className="checkRow dayChecks">
      <legend>{legend}</legend>
      {options.map(([key, label]) => (
        <label key={key}>
          <input type="checkbox" checked={value.includes(key)} onChange={() => onChange(value.includes(key) ? value.filter((v) => v !== key) : [...value, key])} />
          {label}
        </label>
      ))}
    </fieldset>
  );
}

function StaffFields({ value, set }) {
  return (
    <>
      <Field label="Full name"><input required minLength={2} maxLength={80} value={value.name} onChange={(e) => set("name", e.target.value)} /></Field>
      <Checks legend="Food counters" options={CANTEENS.map((c) => [c, counterName(c)])} value={value.canteens} onChange={(v) => set("canteens", v)} />
      <Checks legend="Permissions" options={Object.entries(PERMISSION_LABEL)} value={value.permissions} onChange={(v) => set("permissions", v)} />
    </>
  );
}

function Staff() {
  const [staff, setStaff] = useState(null);
  const [draft, setDraft] = useState(NEW_STAFF);
  const [editing, setEditing] = useState(null);
  const [secret, setSecret] = useState(null); // { staffId, password } — held in memory only
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const poll = usePoll(async (signal) => setStaff((await api("/api/admin/staff", { signal })).staff), 0);

  async function run(work, success) {
    setBusy(true);
    setError("");
    setDone("");
    try {
      await work();
      setStaff((await api("/api/admin/staff")).staff);
      if (success) setDone(success);
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function create(e) {
    e.preventDefault();
    const created = await run(async () => {
      const data = await api("/api/admin/staff", { method: "POST", body: draft });
      setSecret({ staffId: data.staff.staffId, password: data.temporaryPassword });
    });
    if (created) setDraft(NEW_STAFF);
  }

  async function update(e) {
    e.preventDefault();
    const { id, name, canteens, permissions } = editing;
    if (await run(() => api(`/api/admin/staff/${id}`, { method: "PATCH", body: { name, canteens, permissions } }), "Saved. That person has been signed out.")) setEditing(null);
  }

  const resetPassword = (person) =>
    window.confirm(`Reset the password for ${person.staffId}? They will be signed out.`) &&
    run(async () => {
      const data = await api(`/api/admin/staff/${person.id}/reset-password`, { method: "POST" });
      setSecret({ staffId: person.staffId, password: data.temporaryPassword });
    });

  return (
    <>
      <Notice>{error || poll.error?.message}</Notice>
      <Notice tone="success">{done}</Notice>

      <section className="panel">
        <h2>Add a staff member</h2>
        <form className="formStack staffForm" onSubmit={create}>
          <Field label="Staff ID" hint="3–32 letters, numbers, - or _. Used to sign in.">
            <input required minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_\-]{2,31}" autoComplete="off" value={draft.staffId}
              onChange={(e) => setDraft((d) => ({ ...d, staffId: e.target.value.toUpperCase() }))} />
          </Field>
          <StaffFields value={draft} set={(key, value) => setDraft((d) => ({ ...d, [key]: value }))} />
          <div><button className="btn btn-primary" disabled={busy || !draft.canteens.length}>Create account</button></div>
        </form>
      </section>

      <section className="panel">
        <h2>Staff accounts</h2>
        {!staff ? <Skeletons count={2} height={80} /> : (
          <div className="tableWrap" tabIndex={0} role="region" aria-label="Staff accounts">
            <table className="dataTable">
              <thead><tr><th>Staff ID</th><th>Name</th><th>Role</th><th>Counters</th><th>Status</th><th>Last sign-in (IST)</th><th>Sessions</th><th>Actions</th></tr></thead>
              <tbody>
                {staff.map((p) => (
                  <tr key={p.id}>
                    <th scope="row">{p.staffId}</th>
                    <td>{p.name}</td>
                    <td className="capital">{p.role}</td>
                    <td>{p.role === "admin" ? "All counters" : p.canteens.map(counterName).join(", ")}</td>
                    <td>{!p.active ? "Disabled" : p.mustChangePassword ? "Must change password" : "Active"}</td>
                    <td>{istDateTime(p.lastLoginAt)}</td>
                    <td>{p.activeSessions}</td>
                    <td>
                      {p.role === "staff" && (
                        <div className="row">
                          <button type="button" className="btn btn-small" disabled={busy} onClick={() => setEditing({ ...p })} aria-label={`Edit ${p.staffId}`}>Edit</button>
                          <button type="button" className={`btn btn-small ${p.active ? "btn-danger" : ""}`} disabled={busy} aria-label={`${p.active ? "Disable" : "Enable"} ${p.staffId}`}
                            onClick={() => window.confirm(`${p.active ? "Disable" : "Enable"} ${p.staffId}?`) && run(() => api(`/api/admin/staff/${p.id}`, { method: "PATCH", body: { active: !p.active } }), p.active ? "Account disabled." : "Account enabled.")}>
                            {p.active ? "Disable" : "Enable"}
                          </button>
                          <button type="button" className="btn btn-small" disabled={busy} onClick={() => resetPassword(p)} aria-label={`Reset password for ${p.staffId}`}>Reset password</button>
                          <button type="button" className="btn btn-small" disabled={busy || !p.activeSessions} aria-label={`Sign out ${p.staffId} everywhere`}
                            onClick={() => run(() => api(`/api/admin/staff/${p.id}/revoke-sessions`, { method: "POST" }), "Signed out everywhere.")}>
                            Sign out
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
      </section>

      {editing && (
        <Dialog title={`Edit ${editing.staffId}`} onClose={() => setEditing(null)}>
          <form className="formStack" onSubmit={update}>
            <StaffFields value={editing} set={(key, value) => setEditing((p) => ({ ...p, [key]: value }))} />
            <button className="btn btn-primary" disabled={busy || !editing.canteens.length}>Save changes</button>
          </form>
        </Dialog>
      )}
      {secret && (
        <Dialog title="Temporary password" onClose={() => setSecret(null)}>
          <p>Give this to <strong>{secret.staffId}</strong>. It is shown only once and must be changed at first sign-in.</p>
          <div className="pin" data-testid="temporary-password">{secret.password}</div>
          <button type="button" className="btn btn-primary" onClick={() => setSecret(null)}>I have noted it</button>
        </Dialog>
      )}
    </>
  );
}

function Payments() {
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function reconcile() {
    setBusy(true);
    setError("");
    try {
      setResult(await api("/api/admin/reconcile", { method: "POST", timeout: 60000 }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>Payment reconciliation</h2>
      <p className="sectionSub small">Checks unpaid and refunding orders against Razorpay. This also runs automatically.</p>
      <button type="button" className="btn" onClick={reconcile} disabled={busy}>{busy ? "Checking…" : "Reconcile now"}</button>
      <Notice>{error}</Notice>
      {result && (
        <>
          <Notice tone="success">
            Checked {result.checked} orders. {Object.entries(result.outcomes).map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`).join(", ")}
          </Notice>
          {result.flagged.length > 0 && (
            <ul>{result.flagged.map((o) => <li key={o._id}>#{o.code} ({counterName(o.canteen)}): {o.reviewFlag}</li>)}</ul>
          )}
        </>
      )}
    </section>
  );
}

function AuditTrail() {
  const [log, setLog] = useState({ items: [], nextCursor: null });
  const [error, setError] = useState("");
  const poll = usePoll(async (signal) => setLog(await api("/api/admin/audit", { signal })), 0);

  async function more() {
    setError("");
    try {
      const data = await api(`/api/admin/audit?cursor=${encodeURIComponent(log.nextCursor)}`);
      setLog((l) => ({ items: [...l.items, ...data.items], nextCursor: data.nextCursor }));
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <section className="panel">
      <div className="rowBetween">
        <h2>Audit log</h2>
        <button type="button" className="btn btn-small" onClick={poll.refresh}>↻ Refresh log</button>
      </div>
      <Notice>{error || poll.error?.message}</Notice>
      <div className="tableWrap" tabIndex={0} role="region" aria-label="Audit log">
        <table className="dataTable">
          <thead><tr><th>When (IST)</th><th>Who</th><th>Action</th><th>Target</th><th>Counter</th></tr></thead>
          <tbody>
            {log.items.map((entry) => (
              <tr key={entry._id}>
                <td>{istDateTime(entry.createdAt)}</td>
                <td>{entry.actorName || "—"} ({entry.actorRole || "system"})</td>
                <td>{entry.action}</td>
                <td>{entry.target || "—"}</td>
                <td>{entry.canteen ? counterName(entry.canteen) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {log.nextCursor && <button type="button" className="btn btn-small" onClick={more}>Load older entries</button>}
    </section>
  );
}

export default function AdminPage() {
  const user = useRequireRole("admin");
  return (
    <Layout>
      <PageHead kicker="Administration" title="Admin" sub="Staff accounts, payment checks and the audit trail." />
      {user ? (
        <>
          <Staff />
          <Payments />
          <AuditTrail />
        </>
      ) : <Skeletons label="Loading" />}
    </Layout>
  );
}
