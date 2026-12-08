"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Notice } from "@/components/ui";
import { api } from "@/lib/api";
import { setSession } from "@/lib/session";
import { safeNext, homeFor } from "@/lib/redirect";
import { BRAND } from "@/lib/brand";

const COPY = {
  login: "Sign in to order ahead, pay after confirmation and collect when ready.",
  register: "Enter your email and we will send a verification code.",
  verify: "Enter the code from your email and choose a password.",
  forgot: "Enter your email to receive a password reset code.",
  reset: "Enter the code from your email and a new password.",
};

const PASSWORD_HINT = "At least 10 characters, with a letter and a number.";

function LoginPageInner() {
  const router = useRouter();
  const params = useSearchParams();

  const [role, setRole] = useState(params.get("role") === "staff" ? "staff" : "student");
  const [mode, setMode] = useState("login");
  const [form, setForm] = useState({ identifier: "", password: "", name: "", code: "" });
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [busy, setBusy] = useState(false);
  const [cooldown, setCooldown] = useState(0); // seconds before another email may be requested

  useEffect(() => {
    if (!cooldown) return undefined;
    const timer = setTimeout(() => setCooldown((s) => s - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const go = (next, nextInfo = "") => {
    setMode(next);
    setError("");
    setInfo(nextInfo);
    setForm((f) => ({ ...f, password: "", code: "" }));
  };

  function signedIn(data) {
    setSession(data);
    router.replace(data.user.mustChangePassword ? "/account" : safeNext(params.get("next"), homeFor(data.user)));
  }

  /** Asks for a code and moves on to entering it, including when one was just sent. */
  async function requestCode(email, purpose) {
    const path = purpose === "register" ? "register/start" : "forgot-password";
    const next = purpose === "register" ? "verify" : "reset";
    try {
      const data = await api(`/api/auth/${path}`, { method: "POST", body: { email } });
      go(next, data.message);
      setCooldown(data.retryAfterSeconds || 60);
    } catch (err) {
      if (err.code !== "MAIL_COOLDOWN") throw err;
      go(next, err.message);
      setCooldown(Math.min(err.details?.retryAfterSeconds || 60, 3600));
    }
  }

  async function resend() {
    setBusy(true);
    setError("");
    try {
      await requestCode(form.identifier.trim(), mode === "verify" ? "register" : "reset");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    setError("");
    setBusy(true);
    const email = form.identifier.trim();
    const post = (path, body) => api(`/api/auth/${path}`, { method: "POST", body });
    try {
      if (mode === "login") {
        signedIn(await post("login", { identifier: email, password: form.password }));
      } else if (mode === "register") {
        await requestCode(email, "register");
      } else if (mode === "verify") {
        signedIn(await post("register/complete", { email, code: form.code.trim(), name: form.name.trim(), password: form.password }));
      } else if (mode === "forgot") {
        await requestCode(email, "reset");
      } else {
        const data = await post("reset-password", { email, code: form.code.trim(), password: form.password });
        go("login", data.message);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const needsCode = mode === "verify" || mode === "reset";
  const needsPassword = mode === "login" || needsCode;
  const buttonLabel = { login: "Continue", register: "Send code", verify: "Create account", forgot: "Send reset code", reset: "Update password" }[mode];

  return (
    <main className="loginScreen">
      <div className="loginShell">
        <div className="loginCardPanel">
          <Link href="/" className="loginBrand">
            {/* eslint-disable-next-line @next/next/no-img-element -- the app icon */}
            <img src="/icon.png" alt="" width={44} height={44} />
            {BRAND.name}
          </Link>
          <div className="loginRoleTabs" role="group" aria-label="Account type">
            {["student", "staff"].map((r) => (
              <button key={r} type="button" aria-pressed={role === r} className={`loginRoleTab ${role === r ? "active" : ""}`}
                onClick={() => { setRole(r); setForm({ identifier: "", password: "", name: "", code: "" }); go("login"); }}>
                {r === "student" ? "Customer" : "Staff"}
              </button>
            ))}
          </div>

          {role === "student" && (
            <div className="row loginModes">
              <button type="button" className="loginMode" aria-pressed={mode === "login"} onClick={() => go("login")}>Sign in</button>
              <button type="button" className="loginMode" aria-pressed={mode === "register" || mode === "verify"} onClick={() => go("register")}>Create account</button>
            </div>
          )}

          <div className="loginCopy">
            <h1>Good food starts here.</h1>
            <p>{role === "staff" ? "Sign in with the staff ID your administrator gave you." : COPY[mode]}</p>
          </div>

          <Notice tone="info">{info}</Notice>

          <form className="loginFormWrap" onSubmit={submit}>
            <label className="visuallyHidden" htmlFor="identifier">{role === "staff" ? "Staff ID" : "Email"}</label>
            <input id="identifier" className="loginInput" required autoComplete="username" value={form.identifier} onChange={set("identifier")}
              type={role === "staff" ? "text" : "email"} placeholder={role === "staff" ? "Staff ID" : "Email"} readOnly={needsCode} />

            {needsCode && (
              <>
                <label className="visuallyHidden" htmlFor="code">Verification code</label>
                <input id="code" className="loginInput" required inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} placeholder="6-digit code" value={form.code} onChange={set("code")} />
              </>
            )}
            {mode === "verify" && (
              <>
                <label className="visuallyHidden" htmlFor="name">Full name</label>
                <input id="name" className="loginInput" required autoComplete="name" maxLength={80} placeholder="Full name" value={form.name} onChange={set("name")} />
              </>
            )}
            {needsPassword && (
              <>
                <label className="visuallyHidden" htmlFor="password">Password</label>
                <input id="password" className="loginInput" type="password" required maxLength={128} autoComplete={mode === "login" ? "current-password" : "new-password"}
                  placeholder={mode === "reset" ? "New password" : "Password"} value={form.password} onChange={set("password")} />
              </>
            )}
            {needsCode && <small>{PASSWORD_HINT}</small>}

            <Notice>{error}</Notice>

            <button className="loginMainBtn" type="submit" disabled={busy}>{busy ? "Please wait…" : buttonLabel}</button>
          </form>

          {needsCode && (
            <div className="row loginFoot">
              <small>No email? Check your spam folder.</small>
              <button type="button" className="linkBtn" onClick={resend} disabled={busy || cooldown > 0}>
                {cooldown > 0 ? `Resend code in ${cooldown > 90 ? `${Math.ceil(cooldown / 60)} min` : `${cooldown} s`}` : "Resend code"}
              </button>
            </div>
          )}

          <div className="row loginFoot">
            {role === "student" && mode === "login" && <button type="button" className="linkBtn" onClick={() => go("forgot")}>Forgot password?</button>}
            {role === "staff" && <small>Forgot your password? Ask an administrator to reset it.</small>}
            <Link href="/menu" className="linkBtn">Browse the menu</Link>
          </div>
        </div>

        <div className="loginVisualPanel">
          <div className="loginVisualCopy">
            <h2>{BRAND.tagline}</h2>
            <p>Choose your food, wait for the counter to accept it, pay online and collect when ready.</p>
          </div>
        </div>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginPageInner />
    </Suspense>
  );
}
