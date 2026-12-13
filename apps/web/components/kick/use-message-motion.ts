import { useCallback, useRef } from "react";
import type { RefObject } from "react";
import styles from "./kick.module.css";

const easing = "cubic-bezier(0.337, 0.723, 0.064, 1)";
const groupSelector = `.${styles.group}[data-role]`;

function messageRows(view: HTMLElement) {
  return Array.from(view.querySelectorAll<HTMLElement>("article[data-seq]"));
}

function measure(view: HTMLElement) {
  const positions = new Map<string, number>();
  for (const group of view.querySelectorAll<HTMLElement>(groupSelector)) {
    const receipt = group.querySelector<HTMLElement>(`.${styles.timestamp}`);
    const receiptTop = receipt?.getBoundingClientRect().top;
    for (const row of messageRows(group)) {
      const seq = row.dataset.seq!;
      positions.set(seq, row.getBoundingClientRect().top);
      // The receipt can move to a different bubble when the last one is deleted.
      if (receiptTop !== undefined) positions.set("receipt-" + seq, receiptTop);
    }
  }
  return positions;
}

export function useMessageMotion(transcript: RefObject<HTMLDivElement | null>) {
  const positions = useRef<Map<string, number> | null>(null);

  const beforeRemoval = useCallback(async (removed: number[]) => {
    const view = transcript.current;
    if (!view || document.hidden || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const missing = new Set(removed);
    const exits: HTMLElement[] = [];
    for (const group of view.querySelectorAll<HTMLElement>(groupSelector)) {
      const rows = messageRows(group);
      const leaving = rows.filter(row => missing.has(Number(row.dataset.seq)));
      exits.push(...leaving);
      if (leaving.length && leaving.length === rows.length) {
        const receipt = group.querySelector<HTMLElement>(`.${styles.timestamp}`);
        if (receipt) exits.push(receipt);
      }
    }
    const animations = exits.map(element => {
      element.inert = true;
      return element.animate(
        [{ opacity: 1, scale: "1" }, { opacity: 0, scale: "0.9" }],
        { duration: 150, easing, fill: "forwards" },
      );
    });
    await Promise.allSettled(animations.map(animation => animation.finished));
    if (!view.isConnected) return;
    positions.current = measure(view);
  }, [transcript]);

  const closeGaps = useCallback(() => {
    const previous = positions.current;
    const view = transcript.current;
    positions.current = null;
    if (!previous || !view) return;
    // Measure both layouts in viewport coordinates. At the bottom the rows above
    // a deletion move down, while in scrolled history the rows below move up.
    const bounds = view.getBoundingClientRect();
    const moves = new Map<HTMLElement, number>();
    function move(element: HTMLElement, top: number | undefined) {
      if (top === undefined) return;
      const rect = element.getBoundingClientRect();
      if (Math.min(top, rect.top) > bounds.bottom || Math.max(top, rect.top) + rect.height < bounds.top) return;
      const delta = top - rect.top;
      if (delta) moves.set(element, delta);
    }
    for (const row of messageRows(view)) {
      const seq = row.dataset.seq!;
      move(row, previous.get(seq));
      const receipt = row.nextElementSibling;
      if (receipt instanceof HTMLElement && receipt.classList.contains(styles.timestamp)) {
        move(receipt, previous.get("receipt-" + seq));
      }
    }
    for (const [element, delta] of moves) {
      element.animate([{ transform: `translateY(${delta}px)` }, { transform: "none" }], { duration: 200, easing });
    }
  }, [transcript]);

  return { beforeRemoval, closeGaps };
}
