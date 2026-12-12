"use client";

import { useState } from "react";
import { ActionButton, TextField } from "@kick/ui";
import styles from "./page.module.css";

export function Waitlist() {
  const [unavailable, setUnavailable] = useState(false);

  return (
    <form className={styles.waitlist} onSubmit={(event) => {
      event.preventDefault();
      setUnavailable(true);
    }}>
      <div className={styles.controls}>
        <TextField className={styles.email} type="email" placeholder="Email Address"
          aria-label="Email Address" autoComplete="email" required />
        <ActionButton type="submit" accent className={styles.join}>Join Waitlist</ActionButton>
      </div>
      <p role="status" className={unavailable ? styles.notice : styles.consent}>
        {unavailable
          ? "The waitlist isn’t open yet. Your email hasn’t been saved."
          : <>By clicking “Join Waitlist”, you agree to our <u>privacy policy</u></>}
      </p>
    </form>
  );
}
