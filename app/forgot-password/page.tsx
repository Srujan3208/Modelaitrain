"use client";

import { FormEvent, useState } from "react";
import Link from "next/link";
import { createClient } from "@supabase/supabase-js";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setMessage(""); setError("");
    try {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      if (!url || !key) throw new Error("Authentication is not configured. Please contact the TREAN AI administrator.");
      const supabase = createClient(url, key);
      const { error: resetError } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (resetError) throw resetError;
      setMessage("If an account exists for this email, a password recovery link has been sent. Check your inbox.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to send the recovery email. Please try again.");
    } finally { setBusy(false); }
  }

  return <main className="recovery-shell"><section className="recovery-card">
    <Link className="back-link" href="/login">← Back to sign in</Link>
    <div className="brand">TREAN<span>AI</span></div>
    <p className="eyebrow">ACCOUNT RECOVERY</p>
    <h1>Forgot your password?</h1>
    <p className="muted">Enter the email address associated with your account. We’ll send you a secure recovery link.</p>
    <form onSubmit={submit}>
      <label htmlFor="email">Email address</label>
      <input id="email" type="email" autoComplete="email" required value={email} onChange={e=>setEmail(e.target.value)} placeholder="you@example.com"/>
      <button disabled={busy}>{busy ? "Sending…" : "Send recovery link"}</button>
    </form>
    {message && <p role="status" className="success">{message}</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </section>
  <style jsx>{`
    .recovery-shell{min-height:100svh;display:grid;place-items:center;padding:24px;background:#090812;color:#f5f1ff;font-family:Arial,sans-serif}
    .recovery-card{width:min(100%,440px);padding:34px;border:1px solid rgba(177,151,255,.2);border-radius:22px;background:#151321;box-shadow:0 24px 80px #0006}
    .back-link{display:inline-block;color:#c3b4e8;text-decoration:none;font-size:13px;margin-bottom:32px}
    .brand{font-weight:800;letter-spacing:.08em;font-size:18px}.brand span{color:#b18aff}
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
