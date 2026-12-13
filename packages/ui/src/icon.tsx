import styles from "./icon.module.css";

export type KickIconName = "kick" | "teams" | "saves" | "computer" | "openai" | "stop"
  | "reply" | "copy" | "edit" | "delete"
  | "profile-memory" | "providers" | "integrations" | "skills" | "automations" | "access" | "usage" | "logout" | "close" | "chevron-down"
  | "clip" | "play" | "sign-in-arrow" | "passkey" | "claude" | "openrouter"
  | "googlegemini" | "deepseek" | "mistralai" | "perplexity" | "xiaomi" | "alibabacloud";

export function KickIcon({ name }: { name: KickIconName }) {
  return <span aria-hidden="true" className={styles.icon} data-icon={name} />;
}
