import type { HTMLAttributes } from "react";
import { Rounded } from "./rounded";
import styles from "./popover.module.css";

export type PopoverProps = HTMLAttributes<HTMLElement> & {
  as?: "div" | "section";
  open: boolean;
  fluid?: boolean;
};

export function Popover({ as: Panel = "div", open, fluid, className = "", ...panel }: PopoverProps) {
  return (
    <div className={styles.pickerPosition} data-open={open || undefined} data-fluid={fluid || undefined} inert={!open}>
      <Rounded radius={24}>
        <Panel {...panel} className={`${styles.picker} ${className}`} />
      </Rounded>
    </div>
  );
}
