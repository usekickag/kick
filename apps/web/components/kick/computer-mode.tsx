"use client";

import Scritto from "@scritto/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import { KickIcon, Popover, Rounded } from "@kick/ui";
import { kickRequest, postJson } from "./api";
import type { DirectStatus } from "./api";
import { directMarks, sliderDuration, sliderMax, sliderPosition } from "./direct-scale";
import styles from "./kick.module.css";

const sliderKeys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"];

function timeText(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor(seconds / 60) % 60;
  const secs = String(seconds % 60).padStart(2, "0");
  return hours ? `${hours}:${String(mins).padStart(2, "0")}:${secs}` : `${mins}:${secs}`;
}

export function ComputerMode({ chatId, controlsVisible }: { chatId: string; controlsVisible: boolean }) {
  const [status, setStatus] = useState<DirectStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const changing = useRef(false);
  const drag = useRef<{ position: number; changed: boolean } | null>(null);
  const revision = useRef(0);
  const lease = status?.grant;
  const remainingExact = lease?.active ? Math.max(0, (lease.expiresAt - now) / 1000) : 0;
  const remaining = Math.ceil(remainingExact);
  const active = remaining > 0;
  const finishing = (status?.finishing.length ?? 0) > 0;
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (changing.current) return;
      const requestedRevision = revision.current;
      try {
        const current = await kickRequest<DirectStatus>(`/conversations/${chatId}/direct`, { signal });
        if (!signal?.aborted && requestedRevision === revision.current) {
          setStatus(current);
          setNow(Date.now());
        }
      } catch (issue) {
        if (!signal?.aborted && requestedRevision === revision.current) {
          setError(issue instanceof Error ? issue.message : "Couldn’t check Direct.");
        }
      }
    },
    [chatId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const interval = open || active || finishing ? setInterval(() => void refresh(controller.signal), 4000) : undefined;
    return () => {
      controller.abort();
      clearInterval(interval);
    };
  }, [active, finishing, open, refresh]);

  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    const interval = setInterval(tick, open ? 100 : 250);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [active, open]);

  useEffect(() => {
    if (!open) return;
    slider.current?.focus();
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) {
        drag.current = null;
        setPreview(null);
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  useEffect(() => {
    if (controlsVisible) return;
    drag.current = null;
    setOpen(false);
    setPreview(null);
  }, [controlsVisible]);

  function closePicker() {
    drag.current = null;
    setOpen(false);
    setPreview(null);
    trigger.current?.focus();
  }

  async function commit(duration: number) {
    if (changing.current) return;
    changing.current = true;
    revision.current++;
    setPreview(duration);
    setBusy(true);
    setError("");
    try {
      if (duration === 0) {
        if (lease?.active) await kickRequest(`/direct/${lease.id}`, { method: "DELETE" });
        setStatus((previous) => (previous ? { ...previous, grant: null } : previous));
      } else {
        const grant = await kickRequest<{ id: string; expires_at: number }>(
          `/conversations/${chatId}/direct`,
          postJson({ seconds: duration }),
        );
        setNow(Date.now());
        setStatus((previous) => ({
          online: true,
          grant: { id: grant.id, expiresAt: grant.expires_at, minutes: duration / 60, active: true },
          finishing: previous?.finishing ?? [],
        }));
      }
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Couldn’t change computer mode.");
    } finally {
      setPreview(null);
      changing.current = false;
      setBusy(false);
    }
  }

  function sliderKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!sliderKeys.includes(event.key)) return;
    event.preventDefault();
    if (changing.current || drag.current) return;
    const current = preview ?? remaining;
    const step = event.shiftKey ? 1 : 15;
    switch (event.key) {
      case "Home":
        setPreview(0);
        break;
      case "End":
        setPreview(directMarks[3]);
        break;
      case "PageUp":
        setPreview(directMarks.find((mark) => mark > current) ?? directMarks[3]);
        break;
      case "PageDown":
        setPreview(directMarks.findLast((mark) => mark < current) ?? 0);
        break;
      case "ArrowLeft":
      case "ArrowDown":
        setPreview(Math.max(0, current - step));
        break;
      default:
        setPreview(Math.min(directMarks[3], current + step));
    }
  }

  const position = sliderPosition(preview ?? remainingExact);
  const duration = preview ?? remaining;
  const mode = active ? "Direct" : "Virtual";
  const pickerMode = duration ? "Direct" : "Virtual";
  return (
    <div ref={picker} className={styles.mode}>
      <Rounded>
        <button
          ref={trigger}
          type="button"
          className={styles.control}
          data-direct={active || undefined}
          disabled={busy}
          aria-expanded={open}
          aria-controls="kick-computer-mode"
          onClick={() => {
            setPreview(null);
            setError("");
            setOpen(!open);
          }}
        >
          <KickIcon name="computer" />
          <Scritto value={mode} respectMotionPreference />
          {active && (
            <>
              {" "}
              · <Scritto value={timeText(remaining)} trend={-1} respectMotionPreference />
            </>
          )}
        </button>
      </Rounded>
      <Popover
        as="section"
        open={open}
        id="kick-computer-mode"
        aria-label="Computer mode"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            closePicker();
          }
        }}
      >
        <div>
          <Scritto value={pickerMode} respectMotionPreference />
          {duration > 0 && (
            <span className={styles.muted}>
              {" · "}
              <Scritto value={timeText(duration)} trend={preview === null ? -1 : undefined} respectMotionPreference />
            </span>
          )}
        </div>
        <div
          className={styles.slider}
          data-adjusting={preview !== null || undefined}
          data-dragging={drag.current !== null || undefined}
          style={{ "--position": position / sliderMax } as CSSProperties}
        >
          <div className={styles.track} aria-hidden="true">
            <Rounded radius={23}>
              <div className={styles.rail} />
            </Rounded>
            {position > 0 && (
              <Rounded radius={23}>
                <div className={styles.fill} />
              </Rounded>
            )}
            <div className={styles.markers}>
              {directMarks.map((value) => (
                <Rounded key={value} radius={4}>
                  <span />
                </Rounded>
              ))}
            </div>
          </div>
          <Rounded>
            <div className={styles.thumb} aria-hidden="true">
              <Rounded>
                <div className={styles.thumbFace}>
                  <Rounded radius={4}>
                    <span />
                  </Rounded>
                </div>
              </Rounded>
            </div>
          </Rounded>
          <input
            ref={slider}
            type="range"
            min={0}
            max={sliderMax}
            step={1}
            value={Math.round(drag.current?.position ?? position)}
            aria-label="Computer access duration"
            aria-valuetext={duration ? `Direct · ${timeText(duration)}` : "Virtual"}
            aria-disabled={busy}
            onPointerDown={(event) => {
              if (changing.current) {
                event.preventDefault();
                return;
              }
              drag.current = { position: event.currentTarget.valueAsNumber, changed: false };
              setPreview(remaining);
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onChange={(event) => {
              if (changing.current) return;
              const raw = event.currentTarget.valueAsNumber;
              if (drag.current) {
                drag.current.position = raw;
                drag.current.changed = true;
                setPreview(sliderDuration(raw));
              } else {
                void commit(sliderDuration(raw));
              }
            }}
            onPointerUp={() => {
              const adjustment = drag.current;
              drag.current = null;
              if (adjustment?.changed) void commit(sliderDuration(adjustment.position));
              else setPreview(null);
            }}
            onPointerCancel={() => {
              drag.current = null;
              setPreview(null);
            }}
            onKeyDown={sliderKeyDown}
            onKeyUp={(event) => {
              if (sliderKeys.includes(event.key) && preview !== null && !drag.current) void commit(preview);
            }}
          />
        </div>
        {(error || status?.online === false) && (
          <div role="status" className={styles.pickerNotice}>
            {error || "The Direct bridge is offline"}
          </div>
        )}
      </Popover>
      {!active && finishing && (
        <span className={styles.finishing} role="status">
          Direct command finishing
        </span>
      )}
    </div>
  );
}
