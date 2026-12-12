import styles from "./icon.module.css";

export type KickIconName =
  | "kick"
  | "teams"
  | "saves"
  | "computer"
  | "openai"
  | "stop"
  | "clip"
  | "play"
  | "sign-in-arrow"
  | "passkey";

export function KickIcon({ name }: { name: KickIconName }) {
  return <span aria-hidden="true" className={styles.icon} data-icon={name} />;
}
