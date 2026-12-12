"use client";

import type { ComponentProps } from "react";
import { Rounded } from "./rounded";
import styles from "./action-button.module.css";

export type ActionButtonProps = ComponentProps<"button"> & { accent?: boolean };

export function ActionButton({ accent, className = "", type = "button", ...props }: ActionButtonProps) {
  return (
    <Rounded>
      <button {...props} type={type} className={`${styles.action} ${className}`} data-accent={accent || undefined} />
    </Rounded>
  );
}
