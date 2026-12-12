"use client";

import type { ReactNode } from "react";
import { Rounded } from "./rounded";
import styles from "./message.module.css";

export type MessageBubbleProps = {
  children: ReactNode;
  tone?: "agent" | "user";
  enter?: boolean;
  formatted?: boolean;
};

export function MessageBubble({ children, tone = "agent", enter, formatted }: MessageBubbleProps) {
  return (
    <div className={styles.bubblePosition} data-enter={enter || undefined} data-tone={tone}>
      <Rounded radius={21}>
        {formatted ? (
          <div className={`${styles.bubble} ${styles.markdown}`}>{children}</div>
        ) : (
          <p className={styles.bubble}>{children}</p>
        )}
      </Rounded>
    </div>
  );
}

export function MarkdownTable({ children }: { children?: ReactNode }) {
  return (
    <div className={styles.markdownTable}>
      <table>{children}</table>
    </div>
  );
}

export type RetryButtonProps = { message: string; onClick: () => void };

export function RetryButton({ message, onClick }: RetryButtonProps) {
  return (
    <Rounded radius={21}>
      <button type="button" className={styles.retry} onClick={onClick}>
        Failed · {message} <span>Retry…</span>
      </button>
    </Rounded>
  );
}
