"use client";

import { Slot, useSmoothCorners } from "@lisse/react";
import { useRef } from "react";
import type { ReactElement } from "react";

export function Rounded({ children, radius = 62 }: { children: ReactElement; radius?: number }) {
  const ref = useRef<HTMLElement>(null);
  const fallback = radius + "px";
  useSmoothCorners(ref, { radius, smoothing: 0.67 }, { fallbackBorderRadius: fallback });
  return <Slot ref={ref} style={{ borderRadius: fallback }}>{children}</Slot>;
}
