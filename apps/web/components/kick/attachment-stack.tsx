"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import { Rounded } from "@kick/ui";
import styles from "./attachment-stack.module.css";

export const isPhoto = (name: string) => /\.(avif|gif|jpe?g|png|webp)$/i.test(name);
export const artifactRoute = "/api/kick/artifacts?";
export const artifactHref = (path: string) => artifactRoute + new URLSearchParams({ path });

type Props =
  | { side: "composer"; files: File[]; remove: (file: File) => void; children: ReactNode }
  | { side: "agent" | "user"; files: string[]; enter: boolean };

function Cross({ size }: { size: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 12 12" fill="none">
    <path d="M3 3L9 9M9 3L3 9" stroke="currentColor" strokeLinecap="round" />
  </svg>;
}

function Thumbnail({ file, name }: { file: File | string; name: string }) {
  const [failed, setFailed] = useState(false);
  const image = isPhoto(name);
  const [preview, setPreview] = useState<string>();
  useEffect(() => {
    if (!image || typeof file === "string") return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file, image]);
  const src = typeof file === "string" ? artifactHref(file) : preview;
  return <Rounded radius={9}>
    <span className={styles.photo} title={name} data-press-scale={image && typeof file !== "string" ? 0.95 : undefined}>
      {image && !failed ? <img src={src} onError={() => setFailed(true)} alt={name} loading={typeof file === "string" ? "lazy" : "eager"} draggable={false} />
        : <span aria-hidden="true" className={styles.document}>T</span>}
    </span>
  </Rounded>;
}

// Left to right in the open row. The same layers rotate around their centers in the stack.
const positions = [
  { x: 1.62, angle: 4 },
  { x: 7.62, angle: -10 },
  { x: 15.8, angle: 9 },
];

export function AttachmentStack(props: Props) {
  const { files, side } = props;
  const draft = side === "composer";
  const [expanded, setExpanded] = useState(false);
  const stack = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const stripId = useId();
  const count = files.length;
  const singleDownload = !draft && count === 1;
  const open = singleDownload || (expanded && count > 0);

  function removePreview(event: MouseEvent<HTMLButtonElement>) {
    if (!draft || open || event.button !== 2 || !strip.current || !window.matchMedia("(hover: hover)").matches) return;
    // The toggle covers the inert hover strip. Hit-test only the five visible tiles as they move.
    const index = Array.from(strip.current.children).slice(0, 5).findIndex(tile => {
      const { left, right, top, bottom } = tile.getBoundingClientRect();
      return event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom;
    });
    const file = props.files[index];
    if (!file || !isPhoto(file.name)) return;
    event.preventDefault();
    props.remove(file);
  }

  useEffect(() => {
    if (!count) setExpanded(false);
    if (!open || singleDownload) return;
    function dismiss(event: PointerEvent) {
      if (!draft && !stack.current?.contains(event.target as Node)) setExpanded(false);
    }
    function onEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (stack.current?.contains(document.activeElement)) toggle.current?.focus({ preventScroll: true });
      setExpanded(false);
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", onEscape);
    };
  }, [open, count, draft, singleDownload]);

  const copies = new Map<string, number>();
  return <div ref={stack} className={draft ? styles.draft : styles.sent}
    data-open={open || undefined} data-enter={(!draft && props.enter) || undefined}
    style={{ "--count": count, "--stack-width": count === 1 ? "48px" : "67.26px" } as CSSProperties}>
    {draft && props.children}
    {count > 0 && <>
      {!singleDownload && <button ref={toggle} type="button" className={styles.toggle}
        aria-controls={stripId} data-press-with={open ? undefined : stripId}
        data-press-scale={!open && files.some(file => isPhoto(typeof file === "string" ? file : file.name)) ? 0.95 : undefined}
        aria-label={open ? "Collapse attachments" : `Expand ${count} ${count === 1 ? "attachment" : "attachments"}`}
        aria-expanded={open} onClick={() => setExpanded(!open)} onContextMenu={draft ? removePreview : undefined}>
        {draft && <Rounded radius={3}><span className={styles.close}><Cross size={13} /></span></Rounded>}
      </button>}
      <div ref={strip} id={stripId} className={styles.strip} inert={!open}>
        {files.map((file, index) => {
          const name = typeof file === "string" ? file.split("/").pop()!.replace(/^\d+-/, "") : file.name;
          const slot = count === 2 && index === 1 ? 2 : Math.min(index, 2);
          const position = count === 1 ? { x: 0, angle: 0 } : positions[slot];
          const key = typeof file === "string" ? file : [name, file.size, file.lastModified].join("-");
          const copy = copies.get(key) ?? 0;
          copies.set(key, copy + 1);
          const thumbnail = <Thumbnail file={file} name={name} />;
          return <div key={key + ":" + copy} className={styles.tile} title={name} style={{
            "--index": index, "--x": position.x + "px", "--angle": position.angle + "deg",
            "--fan": count === 1 ? 0 : slot, zIndex: side === "user" ? index : count - index,
          } as CSSProperties}>
            {typeof file === "string"
              ? <a href={artifactHref(file)} aria-label={`Download ${name}`} download={name}
                  data-press-scale={isPhoto(name) ? 0.95 : undefined}>{thumbnail}</a>
              : thumbnail}
            {draft && typeof file !== "string" && <button type="button" className={styles.remove}
              aria-label={`Remove ${name}`} onClick={() => props.remove(file)}>
              <Rounded><span><Cross size={12} /></span></Rounded>
            </button>}
          </div>;
        })}
      </div>
    </>}
  </div>;
}
