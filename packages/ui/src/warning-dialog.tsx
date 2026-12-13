"use client";

import { useId, useLayoutEffect, useRef } from "react";
import { ActionButton } from "./action-button";
import { KickIcon } from "./icon";
import { Rounded } from "./rounded";
import styles from "./warning-dialog.module.css";

export type WarningDialogProps = {
  children: string;
  onConfirm: () => void;
  onCancel: () => void;
};

export function WarningDialog({ children, onConfirm, onCancel }: WarningDialogProps) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const closing = useRef(false);

  useLayoutEffect(() => {
    const element = dialog.current!;
    cancel.current!.autofocus = true;
    element.showModal();
    return () => element.close();
  }, []);

  async function close(action: () => void) {
    const element = dialog.current;
    if (!element || closing.current) return;
    closing.current = true;
    // The backdrop inherits this animation's opacity, including mid-entrance reversals.
    const animations = element.getAnimations();
    for (const animation of animations) animation.reverse();
    await Promise.allSettled(animations.map(animation => animation.finished));
    if (element.open) action();
  }

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={title}
    closedby="any" onCancel={event => {
      event.preventDefault();
      void close(onCancel);
    }}>
    <Rounded radius={24}>
      <div className={styles.panel}>
        <div className={styles.content}>
          <KickIcon name="delete" />
          <h2 id={title}>{children}</h2>
        </div>
        <div className={styles.actions}>
          <ActionButton className={styles.confirm} onClick={() => void close(onConfirm)}>Continue</ActionButton>
          <ActionButton ref={cancel} onClick={() => void close(onCancel)}>Cancel</ActionButton>
        </div>
      </div>
    </Rounded>
  </dialog>;
}
