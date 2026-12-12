"use client";

import { ActionButton, TextField } from "@kick/ui";
import Scritto from "@scritto/react";
import { useEffect, useRef, useState } from "react";
import { normalizeEmail } from "../email";
import styles from "./page.module.css";
import { verificationToken } from "./turnstile";

const messages = {
  idle: "",
  joining: "Joining waitlist…",
  joined: "You’re on the list!",
  invalid: "Invalid email",
  limited: "Wait a minute",
  error: "Couldn’t join",
};

export function Waitlist() {
  const field = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const challenge = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<keyof typeof messages>("idle");
  const locked = status === "joining" || status === "joined";
  const failed = !locked && status !== "idle";
  const buttonLabel = status === "joined" ? "Joined ✓" : failed ? "Try again" : "Join Waitlist";

  useEffect(() => {
    if (status !== "joined") return;
    const timer = window.setTimeout(() => setStatus("idle"), 5000);
    return () => window.clearTimeout(timer);
  }, [status]);

  function showInvalidEmail() {
    input.current?.blur();
    setStatus("invalid");
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // Replay the sign-in field's shake even when the previous attempt was invalid.
    field.current?.animate(
      [0, -7, 6, -4, 2, 0].map((x) => ({ transform: `translateX(${x}px)`, easing: "ease-out" })),
      240,
    );
  }

  async function join() {
    if (locked || !input.current || !challenge.current) return;
    const email = normalizeEmail(input.current.value);
    if (!email) return showInvalidEmail();

    setStatus("joining");
    try {
      const token = await verificationToken(challenge.current);
      const response = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, token }),
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 204) {
        input.current.value = "";
        setStatus("joined");
      } else if (response.status === 400) {
        showInvalidEmail();
      } else {
        setStatus(response.status === 429 ? "limited" : "error");
      }
    } catch {
      setStatus("error");
    }
  }

  return (
    <form
      className={styles.waitlist}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void join();
      }}
    >
      <div className={styles.controls}>
        <div ref={field} className={styles.field} data-status={status}>
          <TextField
            ref={input}
            className={styles.email}
            type="email"
            placeholder="Email Address"
            aria-label="Email Address"
            aria-invalid={status === "invalid"}
            autoComplete="email"
            required
            disabled={locked}
            onFocus={() => {
              if (failed) setStatus("idle");
            }}
          />
          <span className={styles.message} aria-hidden="true">
            <Scritto value={messages[status]} animated={status !== "idle"} respectMotionPreference />
          </span>
          <span role="status" className={styles.screenReaderOnly}>
            {messages[status]}
          </span>
        </div>
        <ActionButton type="submit" accent className={styles.join} disabled={locked} aria-label={buttonLabel}>
          <Scritto value={buttonLabel} aria-hidden="true" respectMotionPreference />
        </ActionButton>
      </div>
      <p className={styles.consent}>
        By clicking “Join Waitlist”, you agree to our <u>privacy policy</u>
      </p>
      <div className={styles.challenge} ref={challenge} />
    </form>
  );
}
