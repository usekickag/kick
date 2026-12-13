import type { KeyboardEvent, PointerEvent } from "react";

const easing = "cubic-bezier(0.337, 0.723, 0.064, 1)";

export function animateButtonPress(event: PointerEvent<HTMLElement> | KeyboardEvent<HTMLElement>) {
  if ("key" in event) {
    if (event.repeat || event.nativeEvent.isComposing || (event.key !== " " && event.key !== "Enter")) return;
  } else if (event.button !== 0 || !event.isPrimary) return;
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest("button:enabled");
  if (!button?.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  // Keep the scale independent of the button's existing transform and opacity.
  const previous = button.getAnimations().find(animation => animation.id === "kick-press");
  const from = previous ? getComputedStyle(button).scale : "1";
  previous?.cancel();
  const press = button.animate({ scale: [from, "0.98"] }, {
    id: "kick-press", duration: 92, easing, fill: "forwards",
  });
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  const release = () => {
    listeners.abort();
    // Let even a quick tap reach 98%, then return without leaving a filled animation.
    void press.finished.then(() => {
      if (press.playState !== "finished") return;
      press.cancel();
      button.animate({ scale: ["0.98", "1"] }, { id: "kick-press", duration: 138, easing });
    }, () => {});
  };

  // Listen outside the button so dragging away before release cannot leave it pressed.
  if ("pointerId" in event) {
    const { pointerId } = event;
    const end = (up: globalThis.PointerEvent) => {
      if (up.pointerId === pointerId) release();
    };
    window.addEventListener("pointerup", end, options);
    window.addEventListener("pointercancel", end, options);
  } else {
    const { key } = event;
    window.addEventListener("keyup", up => {
      if (up.key === key) release();
    }, options);
    button.addEventListener("blur", release, { signal: listeners.signal });
  }
  window.addEventListener("blur", release, { signal: listeners.signal });
}
