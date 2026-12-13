import styles from "./icon.module.css";

export type KickIconName = "kick" | "teams" | "saves" | "computer" | "openai" | "stop"
  | "reply" | "copy" | "edit" | "delete"
  | "clip" | "play" | "sign-in-arrow" | "passkey" | "claude" | "openrouter"
  | "googlegemini" | "deepseek" | "mistralai" | "perplexity" | "xiaomi" | "alibabacloud";

export function KickIcon({ name }: { name: KickIconName }) {
  return <span aria-hidden="true" className={styles.icon} data-icon={name} />;
}
