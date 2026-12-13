"use client";

import { runPasskeyCeremony } from "../../lib/passkey-client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ActionButton, animateButtonPress, KickIcon, TextField } from "@kick/ui";
import styles from "./sign-in.module.css";

export function SignIn({ accountName }: { accountName: string }) {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [wrongPassword, setWrongPassword] = useState(false);
  const passwordInput = useRef<HTMLInputElement>(null);

  async function checkSession(signal?: AbortSignal) {
    setError("");
    try {
      const response = await fetch("/api/session", { signal, cache: "no-store" });
      if (!response.ok) {
        setError(response.status === 503
          ? "Sign-in is unavailable. Check Kick’s server configuration."
          : "Couldn’t check your sign-in. Try again.");
        return;
      }
      const session = await response.json() as { authenticated: boolean };
      setAuthenticated(session.authenticated);
    } catch {
      if (!signal?.aborted) setError("Couldn’t reach Kick. Try again.");
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void checkSession(controller.signal);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!wrongPassword) return;
    passwordInput.current?.focus();
    const timer = setTimeout(() => setWrongPassword(false), 2000);
    return () => clearTimeout(timer);
  }, [wrongPassword]);

  async function updateSession(method: "POST" | "DELETE", form?: HTMLFormElement) {
    setBusy(true);
    setError("");
    setNotice("");
    setWrongPassword(false);
    try {
      const response = await fetch("/api/session", {
        method,
        ...(form && {
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: new FormData(form).get("password") }),
        }),
      });
      if (!response.ok) {
        const input = passwordInput.current;
        if (method === "POST" && response.status === 401 && input) {
          input.value = "";
          setWrongPassword(true);
          return;
        }
        const message = await response.json().catch(() => null) as { error?: string } | null;
        setError(message?.error ?? "Couldn’t update your sign-in. Try again.");
        return;
      }
      form?.reset();
      if (method === "POST") {
        window.location.replace("/");
        return;
      }
      setAuthenticated(false);
    } catch {
      setError("Couldn’t reach Kick. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void updateSession("POST", event.currentTarget);
  }

  async function runPasskey(register: boolean) {
    setError("");
    setNotice("");
    setWrongPassword(false);
    setBusy(true);
    try {
      if (!await runPasskeyCeremony(register)) return;
      if (register) setNotice("Passkey added.");
      else window.location.replace("/");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Kick couldn’t complete the passkey request. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className={styles.page} onPointerDownCapture={animateButtonPress} onKeyDownCapture={animateButtonPress}>
      <section className={styles.content} aria-labelledby="kick-title">
        <h1 id="kick-title">{accountName}</h1>
        {authenticated === null && (error ? (
          <ActionButton onClick={() => void checkSession()}>Try again</ActionButton>
        ) : <p role="status">Checking your sign-in…</p>)}
        {authenticated === true && (
          <>
            <p role="status">{notice || "You’re signed in."}</p>
            <p><Link href="/">Continue to Kick</Link></p>
            <ActionButton disabled={busy} onClick={() => void runPasskey(true)}>
              <KickIcon name="passkey" />Add Passkey
            </ActionButton>
            <ActionButton disabled={busy} onClick={() => void updateSession("DELETE")}>
              {busy ? "Signing out…" : "Sign out"}
            </ActionButton>
          </>
        )}
        {authenticated === false && <>
          <form method="post" action="/api/session" onSubmit={signIn} className={styles.form} aria-busy={busy}>
            <div className={styles.field} data-wrong-password={wrongPassword || undefined}>
              <TextField ref={passwordInput} aria-label="Browser password" name="password" type="password"
                autoComplete="current-password" placeholder="Password..." required maxLength={1024}
                disabled={busy} aria-invalid={wrongPassword || undefined} className={styles.input}
                onChange={() => setWrongPassword(false)} />
              <span className={styles.wrongPassword} aria-hidden="true">Wrong Password</span>
              <span className={styles.screenReaderOnly} role="status">{wrongPassword && "Wrong Password"}</span>
            </div>
            <ActionButton accent type="submit" className={styles.submit} aria-label="Sign in" disabled={busy}>
              <KickIcon name="sign-in-arrow" />
            </ActionButton>
          </form>
          <span className={styles.divider}>or</span>
          <ActionButton disabled={busy} onClick={() => void runPasskey(false)}>
            <KickIcon name="passkey" />Use Passkey
          </ActionButton>
        </>}
        {error && <p className={styles.error} role="alert">{error}</p>}
      </section>
    </main>
  );
}
