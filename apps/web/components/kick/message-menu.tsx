"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { KickIcon, Rounded } from "@kick/ui";
import { reactions } from "../../../../packages/core/src/reactions.ts";
import type { Reaction } from "../../../../packages/core/src/reactions.ts";
import type { SnapshotMessage } from "../../../../packages/core/src/chat.ts";
import { MessageContent } from "./message-content";
import styles from "./message-menu.module.css";

export type MenuAnchor = { seq: number; x: number; y: number; target: HTMLElement; openedAt: number; keyboard?: boolean };
export type MessageAction = Reaction | "Copy" | "Delete";

const names = { "❤️": "Heart", "👍": "Thumbs up", "👎": "Thumbs down", "✅": "Check mark" };
const actions = [
  ["Reply", "reply"], ["Copy", "copy"], ["Save", "saves"], ["Edit", "edit"], ["Delete", "delete"],
] as const;

function Badges({ mine, kick, remove }: { mine: Reaction | null; kick: Reaction | null; remove: () => void }) {
  return <span className={styles.badges}>
    {mine && <button type="button" data-press-scale="0.95" aria-label={"Remove your " + names[mine] + " reaction"}
      title="Remove your reaction" onClick={remove}>{mine}</button>}
    {kick && <span data-press-scale="0.95" role="img" aria-label={"Kick reacted " + names[kick]} title="Kick">{kick}</span>}
  </span>;
}

type ItemProps = Pick<SnapshotMessage, "seq" | "text" | "role" | "user_reaction" | "agent_reaction"> & {
  enter: boolean;
  show: (anchor: MenuAnchor) => void;
  removeReaction: (seq: number) => void;
};

export const MessageItem = memo(function MessageItem({ seq, text, role, enter, show, removeReaction,
  user_reaction: mine, agent_reaction: kick }: ItemProps) {
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  function cancel() {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  }
  useEffect(() => cancel, []);
  function press(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "touch" || !event.isPrimary) return;
    if (event.target instanceof Element && event.target.closest("button")) return;
    const { clientX: x, clientY: y, currentTarget: target, timeStamp: openedAt } = event;
    cancel();
    hold.current = { x, y, timer: window.setTimeout(() => {
      hold.current = null;
      show({ seq, x, y, target, openedAt });
    }, 500) };
  }
  // biome-ignore lint/a11y/noNoninteractiveTabindex: Shift+F10 must also work on plain text messages without links.
  return <article className={styles.item} data-side={role} data-seq={seq} tabIndex={0} aria-haspopup="menu" aria-keyshortcuts="Shift+F10"
    onPointerDown={press} onPointerCancel={cancel} onPointerUp={cancel} onPointerLeave={cancel}
    onPointerMove={event => {
      const start = hold.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) cancel();
    }}
    onContextMenu={event => {
      event.preventDefault();
      cancel();
      show({ seq, x: event.clientX, y: event.clientY, target: event.currentTarget, openedAt: event.timeStamp });
    }}
    onKeyDown={event => {
      if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      show({ seq, x: role === "user" ? rect.right : rect.left, y: rect.bottom,
        target: event.currentTarget, openedAt: event.timeStamp, keyboard: true });
    }}>
    <MessageContent text={text} formatted={role === "assistant"} enter={enter}
      badge={(mine || kick) && <Badges mine={mine} kick={kick} remove={() => removeReaction(seq)} />} />
  </article>;
});

export function MessageMenu({ anchor, message, dismiss: unmount, choose }: {
  anchor: MenuAnchor; message: SnapshotMessage; dismiss: () => void; choose: (action: MessageAction) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const user = message.role === "user";
  const dismiss = useCallback(() => {
    const element = menu.current;
    if (!element || element.inert) return;
    element.inert = true;
    const [slide] = element.getAnimations();
    if (!slide || !slide.currentTime) {
      unmount();
      return;
    }
    // Reverse from the current frame. A new menu may replace this one mid-exit.
    slide.reverse();
    const finish = () => {
      if (menu.current === element) unmount();
    };
    void slide.finished.then(finish, finish);
  }, [unmount]);

  function select(action: MessageAction) {
    if (menu.current?.inert) return;
    dismiss();
    choose(action);
  }

  useLayoutEffect(() => {
    const element = menu.current!;
    const { offsetWidth: width, offsetHeight: height } = element;
    const x = user ? anchor.x - width : anchor.x;
    const y = anchor.y + height + 8 > window.innerHeight ? anchor.y - height : anchor.y;
    const left = Math.max(8, Math.min(x, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - height - 8));
    element.style.left = left + "px";
    element.style.top = top + "px";
    element.style.setProperty("--menu-from-y", anchor.y > top + height / 2 ? "10px" : "-10px");
    if (anchor.keyboard) element.querySelector("button")?.focus({ preventScroll: true });
    else element.focus({ preventScroll: true });
  }, [anchor, user]);

  useEffect(() => {
    function outside(event: Event) {
      if (!menu.current?.contains(event.target as Node)) dismiss();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("scroll", outside, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [dismiss]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      anchor.target.focus({ preventScroll: true });
      dismiss();
      return;
    }
    const items = Array.from(event.currentTarget.querySelectorAll("button:enabled"));
    const index = items.findIndex(item => item === document.activeElement);
    const next = index + 1, prev = index <= 0 ? items.length - 1 : index - 1;
    const keys: Record<string, number> = {
      ArrowLeft: prev, ArrowUp: prev, ArrowRight: next, ArrowDown: next, Home: 0, End: items.length - 1,
    };
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    (items[keys[event.key] % items.length] as HTMLButtonElement).focus();
  }

  return <div className={styles.menu} data-side={message.role} tabIndex={-1} ref={menu}
    role="menu" aria-label="Message actions" onKeyDown={navigate} onContextMenu={event => event.preventDefault()}>
    <Rounded radius={43}>
      <div className={styles.reactions}>
        {reactions.map(emoji => <Rounded key={emoji}>
          <button type="button" role="menuitemcheckbox" tabIndex={-1} aria-checked={message.user_reaction === emoji}
            data-press-scale="0.97" aria-label={names[emoji]} onClick={() => select(emoji)}>{emoji}</button>
        </Rounded>)}
      </div>
    </Rounded>
    <Rounded radius={20}>
      <div className={styles.options}>
        {actions.map(([label, icon]) => {
          if (label === "Edit" && !user) return null;
          const enabled = label === "Copy" || label === "Delete";
          return <Rounded radius={10} key={label}>
            <button type="button" role="menuitem" tabIndex={-1} disabled={!enabled}
              onClick={() => enabled && select(label)}>
              <KickIcon name={icon} />{label}
            </button>
          </Rounded>;
        })}
      </div>
    </Rounded>
  </div>;
}
