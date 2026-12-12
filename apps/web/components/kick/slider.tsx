import type { CSSProperties, ReactElement } from "react";
import { Rounded } from "@kick/ui";
import styles from "./kick.module.css";

type SliderProps = {
  position: number;
  marks: readonly (string | number)[];
  adjusting: boolean;
  dragging: boolean;
  children: ReactElement;
};

export function Slider({ position, marks, adjusting, dragging, children }: SliderProps) {
  return (
    <div className={styles.slider} data-adjusting={adjusting || undefined}
      data-dragging={dragging || undefined}
      style={{ "--position": position } as CSSProperties}>
      <div className={styles.track} aria-hidden="true">
        <Rounded radius={23}><div className={styles.rail} /></Rounded>
        <Rounded radius={23}><div className={styles.fill} /></Rounded>
        <div className={styles.markers}>
          {marks.map((value) => <Rounded key={value} radius={4}><span /></Rounded>)}
        </div>
      </div>
      <Rounded>
        <div className={styles.thumb} aria-hidden="true">
          <Rounded>
            <div className={styles.thumbFace}><Rounded radius={4}><span /></Rounded></div>
          </Rounded>
        </div>
      </Rounded>
      {children}
    </div>
  );
}
