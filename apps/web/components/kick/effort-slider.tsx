import Scritto from "@scritto/react";
import { useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { Effort } from "../../../../packages/core/src/model-catalog.ts";
import { effortIndex, sliderMax, snapPosition } from "./direct-scale";
import { Slider } from "./slider";
import ui from "./model-picker.module.css";

export const labels: Record<Effort, string> = {
  off: "Off", on: "On",
  none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max",
};

type Props = {
  levels: Effort[];
  effort?: Effort;
  busy: boolean;
  save: (level: Effort) => void;
};

export function EffortSlider({ levels, effort, busy, save }: Props) {
  const toggle = levels.includes("on");
  const choices = effort ? levels : [undefined, ...levels];
  const last = choices.length - 1;
  const [preview, setPreview] = useState<number>();
  const pointer = useRef<number | null>(null);
  const raw = useRef<number | undefined>(undefined);
  const position = preview ?? choices.indexOf(effort) * sliderMax / last;
  const index = effortIndex(position, choices.length);
  const value = choices[index];
  const label = value ? labels[value] : "Default";

  function move(next: number) {
    raw.current = next;
    setPreview(snapPosition(next, choices.length));
  }

  function finish(commit: boolean) {
    const next = raw.current;
    pointer.current = null;
    raw.current = undefined;
    setPreview(undefined);
    if (!commit || next === undefined || busy) return;
    const level = choices[effortIndex(next, choices.length)];
    if (level && level !== effort) save(level);
  }

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") { event.preventDefault(); return; }
    const step: Record<string, number> = {
      Home: 0, End: last, ArrowLeft: index - 1, ArrowDown: index - 1, PageDown: index - 1,
      ArrowRight: index + 1, ArrowUp: index + 1, PageUp: index + 1,
    };
    if (!Object.hasOwn(step, event.key)) return;
    event.preventDefault();
    if (!busy && pointer.current === null) move(Math.max(0, Math.min(last, step[event.key])) * sliderMax / last);
  }

  return <div className={ui.effort}>
    <div>{toggle ? "Reasoning" : "Effort"} · <Scritto value={label} respectMotionPreference /></div>
    <Slider marks={choices.map(level => level ?? "default")} position={position / sliderMax}
      adjusting={pointer.current !== null} dragging={pointer.current !== null}>
      <input type="range" min={0} max={sliderMax} step={1} value={Math.round(raw.current ?? position)}
        aria-label={toggle ? "Reasoning" : "Reasoning effort"} aria-disabled={busy} aria-valuetext={label}
        onPointerDown={event => {
          if (busy || !event.isPrimary || event.button !== 0) { event.preventDefault(); return; }
          pointer.current = event.pointerId;
          event.currentTarget.setPointerCapture(event.pointerId);
          move(position);
        }}
        onChange={event => { if (!busy) move(event.currentTarget.valueAsNumber); }}
        onPointerUp={event => { if (pointer.current === event.pointerId) finish(true); }}
        onLostPointerCapture={event => { if (pointer.current === event.pointerId) finish(false); }}
        onPointerCancel={() => finish(false)}
        onKeyDown={keyDown}
        onKeyUp={() => { if (pointer.current === null) finish(true); }}
        onBlur={() => finish(pointer.current === null)} />
    </Slider>
  </div>;
}
