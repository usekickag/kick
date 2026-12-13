"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { KickIcon, MessageBubble, RetryButton, Rounded, WarningDialog } from "@kick/ui";
import { kickRequest, postJson } from "./api";
import type { Snapshot } from "./api";
import { ComputerMode } from "./computer-mode";
import { AttachmentStack } from "./attachment-stack";
import { MessageItem, MessageMenu } from "./message-menu";
import type { MenuAnchor, MessageAction } from "./message-menu";
import { ModelPicker } from "./model-picker";
import { useMessageMotion } from "./use-message-motion";
import { usePersonalChat } from "./use-personal-chat";
import styles from "./kick.module.css";

type Submission = {
  id: string;
  text: string;
  mode: "steer" | "followup";
  files: File[];
};

function artifactPath(id: string, file: File, index: number) {
  const name = file.name.replace(/[^\p{L}\p{N}_. -]/gu, "_").slice(0, 120);
  return `uploads/${id}/${index + 1}-${name || "file"}`;
}

function ownsTextInput(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable
    || target.closest('input, textarea, select, dialog, [role="textbox"], [role="dialog"]'));
}

const seenTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const replyTime = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hour12: true });

function MessageTime({ message, duration }: { message: Snapshot["messages"][number]; duration?: number }) {
  const timestamp = message.role === "assistant" ? message.created_at : message.seen_at;
  if (timestamp == null) return null;
  return <span className={styles.timestamp}>
    {duration !== undefined && <>Completed in {duration}s&nbsp; <b>·</b> &nbsp;</>}
    {message.role === "user" && "Seen at "}
    <time dateTime={new Date(timestamp).toISOString()}>
      {(message.role === "user" ? seenTime : replyTime).format(timestamp)}
    </time>
  </span>;
}

const groupGapMs = 10 * 60_000;

function groups(snapshot: Snapshot | null) {
  const grouped: { messages: Snapshot["messages"]; duration?: number }[] = [];
  if (!snapshot) return grouped;
  const lastReply = new Map<string, (typeof grouped)[number]>();
  for (const message of snapshot.messages) {
    const previous = grouped.at(-1);
    const last = previous?.messages.at(-1);
    if (previous && last?.role === message.role && last.run_id === message.run_id
      && message.created_at - last.created_at < groupGapMs) {
      previous.messages.push(message);
      continue;
    }
    const group = { messages: [message] };
    grouped.push(group);
    if (message.role === "assistant") lastReply.set(message.run_id, group);
  }
  // Only the final group of a split turn gets the completion footer.
  for (const run of snapshot.runs) {
    const reply = lastReply.get(run.id);
    if (reply && run.status === "completed" && run.finished_at !== null) {
      reply.duration = Math.max(1, Math.round((run.finished_at - run.created_at) / 1000));
    }
  }
  return grouped;
}

export function KickChat() {
  const transcript = useRef<HTMLDivElement>(null);
  const { beforeRemoval, closeGaps } = useMessageMotion(transcript);
  const { snapshot, initialSequence, error: connectionError, refresh, modelSaved } = usePersonalChat(beforeRemoval);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const removeFile = (file: File) => setFiles(current => current.filter(item => item !== file));
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState<Submission | null>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [deleteSeq, setDeleteSeq] = useState<number | null>(null);
  const menuMessage = menu && snapshot?.messages.find(message => message.seq === menu.seq);
  const dismissMenu = useCallback(() => setMenu(null), []);
  const [actionError, setActionError] = useState("");
  const attachmentInput = useRef<HTMLInputElement>(null);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const composerPosition = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const firstScroll = useRef(true);
  const scrollTarget = useRef<number | null>(null);
  const previousScrollTop = useRef(0);
  const manualScroll = useRef(false);
  const chatId = snapshot?.conversation.id;
  const latestRun = snapshot?.runs.at(-1);
  const activeRun = snapshot?.runs.find((run) => ["running", "waiting"].includes(run.status))
    ?? snapshot?.runs.find((run) => run.status === "queued");
  const active = Boolean(activeRun);
  const lastRunFailed = !!latestRun?.prompt && (latestRun.status === "failed" || latestRun.status === "interrupted");
  const messageGroups = groups(snapshot);
  const lastMessage = snapshot?.messages.at(-1);
  const typingInLastGroup = activeRun && lastMessage?.role === "assistant" && lastMessage.run_id === activeRun.id;
  const typingIndicator = active && <MessageBubble>
    <span role="status" aria-label="Kick is working" className={styles.working}>• • •</span>
  </MessageBubble>;
  const canSend = Boolean(chatId && !busy && (text.trim() || files.length));

  async function chooseAction(action: MessageAction) {
    if (!menuMessage || !menu) return;
    setActionError("");
    if (menu.keyboard || action === "Delete") menu.target.focus({ preventScroll: true });
    if (action === "Delete") setDeleteSeq(menuMessage.seq);
    else if (action === "Copy") {
      try {
        await navigator.clipboard.writeText(menuMessage.text);
      } catch (issue) {
        setActionError(issue instanceof Error ? issue.message : "Couldn’t copy the message.");
      }
    } else void messageAction(menuMessage.seq, menuMessage.user_reaction === action ? null : action);
  }

  const messageAction = useCallback(async (seq: number, action: Exclude<MessageAction, "Copy"> | null) => {
    setActionError("");
    try {
      const path = "/personal/messages/" + seq;
      if (action === "Delete") {
        await kickRequest(path, { method: "DELETE" });
      } else {
        await kickRequest(path, { ...postJson({ reaction: action }), method: "PATCH" });
      }
      refresh();
    } catch (issue) {
      setActionError(issue instanceof Error ? issue.message : "Couldn’t update the message.");
    }
  }, [refresh]);

  const removeReaction = useCallback((seq: number) => void messageAction(seq, null), [messageAction]);

  useEffect(() => {
    function focusOnTyping(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.metaKey) return;
      if ((event.ctrlKey || event.altKey) && !event.getModifierState("AltGraph")) return;
      if (event.key.length !== 1 && event.key !== "Dead") return;
      if (ownsTextInput(event.target)) return;
      if (event.key === " " && event.target instanceof HTMLElement && event.target.closest('button, a, [role="button"]')) return;
      // Move focus before the browser inserts the character, preserving the draft and caret.
      messageInput.current?.focus({ preventScroll: true });
    }

    function pasteFiles(event: ClipboardEvent) {
      if (event.defaultPrevented || !event.clipboardData?.files.length) return;
      if (event.target !== messageInput.current && ownsTextInput(event.target)) return;
      const pasted = Array.from(event.clipboardData.files);
      event.preventDefault();
      setFiles(current => [...current, ...pasted]);
      messageInput.current?.focus({ preventScroll: true });
    }

    window.addEventListener("keydown", focusOnTyping);
    window.addEventListener("paste", pasteFiles);
    return () => {
      window.removeEventListener("keydown", focusOnTyping);
      window.removeEventListener("paste", pasteFiles);
    };
  }, []);

  const scrollToLatest = useCallback((instant = false) => {
    const view = transcript.current;
    if (!view || !followLatest.current) return;
    const bottom = Math.max(0, view.scrollHeight - view.clientHeight);
    if (Math.abs(bottom - view.scrollTop) <= 1) {
      if (scrollTarget.current !== null) scrollTarget.current = bottom;
    } else if (bottom !== scrollTarget.current) {
      scrollTarget.current = bottom;
      manualScroll.current = false;
      previousScrollTop.current = view.scrollTop;
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      view.scrollTo({ top: bottom, behavior: instant || reducedMotion ? "instant" : "smooth" });
    }
  }, []);

  useLayoutEffect(() => {
    const view = transcript.current;
    const overlay = composerPosition.current;
    if (!view || !overlay) return;
    const measure = () => {
      const clearance = `${overlay.offsetHeight}px`;
      if (view.style.getPropertyValue("--composer-clearance") === clearance) return;
      view.style.setProperty("--composer-clearance", clearance);
      if (!firstScroll.current) scrollToLatest();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(overlay);
    return () => observer.disconnect();
  }, [scrollToLatest]);

  useLayoutEffect(() => {
    if (!snapshot) return;
    scrollToLatest(firstScroll.current);
    firstScroll.current = false;
  }, [snapshot, active, error, connectionError, scrollToLatest]);

  useLayoutEffect(closeGaps, [closeGaps, snapshot?.messages]);

  useEffect(() => {
    if (!activeRun || !activeRun.stop_requested) setStopping(false);
  }, [activeRun?.id, activeRun?.stop_requested]); // A different run can be stopped independently.

  async function send(item: Submission, clearDraft: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    setFailed(null);
    followLatest.current = true;
    try {
      const attachments = item.files.map((file, index) => {
        if (file.size > 16 * 1024 * 1024) throw new Error(`${file.name} exceeds the 16 MB attachment limit.`);
        return { file, path: artifactPath(item.id, file, index) };
      });
      const message = [item.text, ...attachments.map(({ path }) => `Attached file: ${path}`)].filter(Boolean).join("\n");
      if (message.length > 16_000) throw new Error("Shorten the message or remove an attachment.");
      for (const { file, path } of attachments) {
        await kickRequest("/artifacts?" + new URLSearchParams({ path }), { method: "PUT", body: file });
      }
      await kickRequest("/personal/messages", postJson({ id: item.id, text: message, mode: item.mode }));
      if (clearDraft) {
        setText((current) => current.trim() === item.text ? "" : current);
        setFiles((current) => current.filter((file) => !item.files.includes(file)));
      }
      refresh();
    } catch (issue) {
      setFailed(item);
      setError(issue instanceof Error ? issue.message : "Couldn’t send the message.");
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend) return;
    const draft = text.trim();
    const sameDraft = failed && failed.text === draft && failed.files === files;
    void send(sameDraft ? failed : { id: crypto.randomUUID(), mode: "steer", text: draft, files }, true);
  }

  function composerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  async function stop() {
    if (!activeRun || stopping) return;
    setStopping(true);
    setError("");
    try {
      await kickRequest(`/runs/${activeRun.id}/stop`, { method: "POST" });
      refresh();
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Couldn’t stop the run.");
      setStopping(false);
    }
  }

  function retryRun() {
    if (!latestRun || busy) return;
    const recent = snapshot?.messages.findLast((message) => message.role === "user" && message.run_id === latestRun.id);
    void send({ id: crypto.randomUUID(), mode: "followup", text: recent?.text ?? latestRun.prompt, files: [] }, false);
  }

  function interruptAutoScroll() {
    const view = transcript.current;
    if (!view || scrollTarget.current === null) return;
    scrollTarget.current = null;
    followLatest.current = false;
    view.scrollTo({ top: view.scrollTop, behavior: "instant" });
  }

  function startManualScroll() {
    manualScroll.current = true;
    interruptAutoScroll();
  }

  function showControls() {
    manualScroll.current = false;
    setControlsVisible(true);
  }

  return (
    <>
      <div ref={transcript} className={styles.transcript} data-controls-visible={controlsVisible || undefined}
        onWheel={(event) => { if (event.deltaY !== 0) startManualScroll(); }}
        onPointerDown={(event) => {
          if (event.pointerType === "touch" || event.target === event.currentTarget) startManualScroll();
          else interruptAutoScroll();
        }}
        onKeyDown={(event) => {
          if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) startManualScroll();
        }}
        onScroll={(event) => {
          const view = event.currentTarget;
          const previous = previousScrollTop.current;
          previousScrollTop.current = view.scrollTop;
          const distanceFromLatest = view.scrollHeight - view.clientHeight - view.scrollTop;
          if (distanceFromLatest <= 1) {
            scrollTarget.current = null;
            followLatest.current = true;
            showControls();
            return;
          }
          if (scrollTarget.current !== null) {
            const distance = Math.abs(scrollTarget.current - view.scrollTop);
            if (distance <= 1) {
              scrollTarget.current = null;
              return;
            }
            if (distance <= Math.abs(scrollTarget.current - previous)) return;
            scrollTarget.current = null;
          }
          if (manualScroll.current || (view.scrollTop < previous && distanceFromLatest >= 80)) {
            setControlsVisible(false);
            manualScroll.current = false;
          }
          followLatest.current = distanceFromLatest < 80;
        }}>
        <div className={styles.messages} role="log" aria-label="Kick conversation" aria-live="polite">
          {snapshot && !snapshot.messages.length && <div className={styles.group}><MessageBubble>hey! i’m your personal agent.</MessageBubble></div>}
          {messageGroups.map(({ messages: group, duration }, index) => (
            <div key={group[0].id} className={styles.group} data-role={group[0].role}>
              {group.map(message => <MessageItem key={message.id} seq={message.seq} role={message.role} text={message.text}
                user_reaction={message.user_reaction} agent_reaction={message.agent_reaction}
                show={setMenu} removeReaction={removeReaction} enter={initialSequence !== null && message.seq > initialSequence} />)}
              <MessageTime message={group[group.length - 1]} duration={duration} />
              {typingInLastGroup && index === messageGroups.length - 1 && typingIndicator}
            </div>
          ))}
          {actionError && <span role="alert">{actionError}</span>}
          {((active && !typingInLastGroup) || error || connectionError || (!active && lastRunFailed)) && <div className={styles.group}>
            {!typingInLastGroup && typingIndicator}
            {connectionError && <RetryButton message={connectionError} onClick={refresh} />}
            {error && <RetryButton message={error} onClick={() => failed ? void send(failed, true) : active ? void stop() : refresh()} />}
            {!active && !error && latestRun && lastRunFailed && <RetryButton
              message={latestRun.error ?? "The run was interrupted."} onClick={retryRun} />}
          </div>}
        </div>
      </div>
      {menu && menuMessage && <MessageMenu key={menu.openedAt} anchor={menu} message={menuMessage}
        dismiss={dismissMenu} choose={chooseAction} />}
      {deleteSeq !== null && <WarningDialog onCancel={() => setDeleteSeq(null)} onConfirm={() => {
        const message = snapshot?.messages.find(item => item.seq === deleteSeq);
        setDeleteSeq(null);
        if (message) void messageAction(message.seq, "Delete");
      }}>Are you sure you wanna delete this message?</WarningDialog>}
      <div ref={composerPosition} className={styles.composerPosition} data-controls-visible={controlsVisible || undefined}>
        <form className={styles.composer} onSubmit={submit}>
          <div className={styles.controls} data-hidden={!controlsVisible || undefined} inert={!controlsVisible}>
            <div className={styles.options}>
              {chatId && <ComputerMode key={chatId} chatId={chatId} controlsVisible={controlsVisible} />}
              {snapshot?.model && <ModelPicker key={snapshot.providers.map(provider => provider.revision).join()}
                model={snapshot.model} connections={snapshot.providers}
                visible={controlsVisible} onSaved={modelSaved} />}
            </div>
            <Rounded>
              {active ? <button type="button" className={`${styles.control} ${styles.iconControl}`} aria-label="Stop"
                onClick={() => void stop()} disabled={stopping || Boolean(activeRun?.stop_requested)}><KickIcon name="stop" /></button>
                : <button type="submit" className={`${styles.control} ${styles.iconControl}`} aria-label="Send"
                  disabled={!canSend}><KickIcon name="play" /></button>}
            </Rounded>
          </div>
          <AttachmentStack side="composer" files={files} remove={removeFile}>
            <Rounded radius={25}>
              <div className={styles.composerBar}>
                <input ref={attachmentInput} type="file" multiple hidden onChange={(event) => {
                  const next = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  setFiles((current) => [...current, ...next]);
                }} />
                <Rounded>
                  <button type="button" className={styles.attachment} aria-label="Attach files"
                    onClick={() => attachmentInput.current?.click()} disabled={!chatId}><KickIcon name="clip" /></button>
                </Rounded>
                <Rounded radius={21}>
                  <div className={styles.inputFrame}>
                    <textarea ref={messageInput} aria-label="Message" enterKeyHint="send" placeholder="Message…" rows={1}
                      maxLength={16_000} value={text} onChange={(event) => setText(event.currentTarget.value)}
                      onFocus={showControls} onClick={showControls}
                      onKeyDown={composerKeyDown} className={styles.input} />
                  </div>
                </Rounded>
              </div>
            </Rounded>
          </AttachmentStack>
        </form>
      </div>
    </>
  );
}
