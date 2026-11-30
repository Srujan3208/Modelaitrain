"use client";

import { FormEvent, useEffect, useState } from "react";
import Link from "next/link";
import { createClient, SupabaseClient } from "@supabase/supabase-js";

export default function ResetPasswordPage() {
  const [client, setClient] = useState<SupabaseClient | null>(null);
  const [ready, setReady] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key) { setError("Authentication is not configured. Please contact the TREAN AI administrator."); setReady(true); return; }
    const supabase = createClient(url, key);
    setClient(supabase);
    supabase.auth.getSession().then(({ data, error: sessionError }) => {
      if (sessionError) setError(sessionError.message);
      else if (!data.session) setError("This recovery link is invalid or expired. Request a new password reset link.");
      setReady(true);
    });
    const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session) setError("");
    });
    return () => listener.subscription.unsubscribe();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setMessage("");
    if (password.length < 8) { setError("Use at least 8 characters for your new password."); return; }
    if (password !== confirm) { setError("The passwords do not match."); return; }
    if (!client) { setError("Authentication is not ready. Request a new recovery link."); return; }
    setBusy(true);
    try {
      const { data } = await client.auth.getSession();
      if (!data.session) throw new Error("Your recovery session has expired. Request a new recovery link.");
      const { error: updateError } = await client.auth.updateUser({ password });
      if (updateError) throw updateError;
      setMessage("Your password has been updated. You can now sign in with your new password.");
      setPassword(""); setConfirm("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to update your password."); }
    finally { setBusy(false); }
  }

  return <main className="recovery-shell"><section className="recovery-card">
    <Link className="back-link" href="/login">← Back to sign in</Link>
    <div className="brand">TREAN<span>AI</span></div>
    <p className="eyebrow">SECURE ACCOUNT RECOVERY</p>
    <h1>Set a new password</h1>
    <p className="muted">Choose a new password for your TREAN AI account.</p>
    {!ready ? <p className="muted">Verifying your recovery link…</p> : !error || client ? <form onSubmit={submit}>
      <label htmlFor="password">New password</label>
      <input id="password" type="password" autoComplete="new-password" minLength={8} required value={password} onChange={e=>setPassword(e.target.value)} placeholder="At least 8 characters"/>
      <label htmlFor="confirm">Confirm new password</label>
      <input id="confirm" type="password" autoComplete="new-password" minLength={8} required value={confirm} onChange={e=>setConfirm(e.target.value)} placeholder="Enter it again"/>
      <button disabled={busy || !ready}>{busy ? "Updating…" : "Update password"}</button>
    </form> : null}
    {message && <p role="status" className="success">{message}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {error && <Link className="retry-link" href="/forgot-password">Request a new recovery link</Link>}
  </section>
  <style jsx>{`
    .recovery-shell{min-height:100svh;display:grid;place-items:center;padding:24px;background:#090812;color:#f5f1ff;font-family:Arial,sans-serif}
    .recovery-card{width:min(100%,440px);padding:34px;border:1px solid rgba(177,151,255,.2);border-radius:22px;background:#151321;box-shadow:0 24px 80px #0006}
    .back-link,.retry-link{display:inline-block;color:#c3b4e8;text-decoration:none;font-size:13px;margin-bottom:32px}
    .retry-link{margin:16px 0 0;color:#b18aff}.brand{font-weight:800;letter-spacing:.08em;font-size:18px}.brand span{color:#b18aff}
    .eyebrow{margin:28px 0 8px;color:#b18aff;font-size:11px;letter-spacing:.16em;font-weight:700}
    h1{font-size:29px;letter-spacing:-.04em;margin:0 0 10px}.muted{color:#aaa3bb;line-height:1.65;font-size:14px;margin:0 0 24px}
    form{display:grid;gap:10px}label{font-size:13px;color:#ddd5ee}
    input{width:100%;box-sizing:border-box;min-height:48px;border:1px solid #393249;border-radius:12px;background:#0e0c17;color:#fff;padding:0 14px;font-size:15px}
    button{min-height:48px;border:0;border-radius:12px;background:linear-gradient(135deg,#a16df8,#7444d8);color:white;font-weight:700;font-size:14px;margin-top:8px;cursor:pointer}
    button:disabled{opacity:.6;cursor:wait}.success,.error{font-size:13px;line-height:1.5;margin:18px 0 0}.success{color:#8ee0b2}.error{color:#ff9b9b}
    @media(max-width:480px){.recovery-card{padding:26px 22px}}
  `}</style>
  </main>;
}
