import { Waitlist } from "./waitlist";
import styles from "./page.module.css";

export default function Home() {
  return (
    <div className={styles.page}>
      <main className={styles.hero}>
        <header className={styles.intro}>
          <img src="/kick.svg" alt="Kick" width="138" height="40" />
          <h1>Gets things done<br />like a magic wand</h1>
          <p>an easy <u>self-hosted</u> AI agent that runs on your <u>server</u></p>
        </header>
        <Waitlist />
      </main>
      <footer className={styles.footer}>
        <div>
          <span>© 2026 imkukaxd</span>
          <a href="mailto:kick@imkuka.fyi">kick@imkuka.fyi</a>
        </div>
        <div className={styles.links}>
          <u>Privacy policy</u>
          <div>
            <u>Telegram</u>
            <u>Twitter</u>
          </div>
        </div>
      </footer>
    </div>
  );
}
