"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Layout from "@/components/layout";
import { Notice, PageHead, Field, Skeletons } from "@/components/ui";
import { api } from "@/lib/api";
import { setSession, useSession } from "@/lib/session";
import { homeFor } from "@/lib/redirect";

export default function AccountPage() {
  const router = useRouter();
  const { ready, user } = useSession();
  const [form, setForm] = useState({ currentPassword: "", newPassword: "", repeat: "" });
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  async function submit(e) {
    e.preventDefault();
    setError("");
    setDone("");
    if (form.newPassword !== form.repeat) return setError("The new passwords do not match.");
    setBusy(true);
    const forced = user.mustChangePassword;
    try {
      const data = await api("/api/auth/change-password", { method: "POST", body: { currentPassword: form.currentPassword, newPassword: form.newPassword } });
      setSession(data);
      setForm({ currentPassword: "", newPassword: "", repeat: "" });
      setDone("Password updated. Other devices have been signed out.");
      if (forced) router.replace(homeFor(data.user));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Layout>
      <PageHead kicker="Account" title="Your account" sub={user ? `Signed in as ${user.email || user.staffId}.` : undefined} />
      {!ready && <Skeletons count={1} height={240} />}
      {ready && !user && <Notice tone="info">Please sign in to manage your account.</Notice>}
      {user && (
        <section className="panel narrow">
          <h2>Change password</h2>
          {user.mustChangePassword && <Notice tone="warning">Replace your temporary password to continue.</Notice>}
          <form className="formStack" onSubmit={submit}>
            <Field label="Current password"><input type="password" required autoComplete="current-password" value={form.currentPassword} onChange={set("currentPassword")} /></Field>
            <Field label="New password" hint="At least 10 characters, with a letter and a number."><input type="password" required autoComplete="new-password" value={form.newPassword} onChange={set("newPassword")} /></Field>
            <Field label="Repeat new password"><input type="password" required autoComplete="new-password" value={form.repeat} onChange={set("repeat")} /></Field>
            <Notice>{error}</Notice>
            <Notice tone="success">{done}</Notice>
            <button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Update password"}</button>
          </form>
        </section>
      )}
    </Layout>
  );
}
