"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import type { Message } from "../../../../packages/core/src/chat.ts";
import { KickIcon, MessageBubble, RetryButton, Rounded } from "@kick/ui";
import { kickRequest, postJson } from "./api";
import { ComputerMode } from "./computer-mode";
import { MessageContent } from "./message-content";
import { ModelPicker } from "./model-picker";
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

function groups(messages: Message[]) {
  const grouped: Message[][] = [];
  for (const message of messages) {
    const previous = grouped.at(-1);
    if (previous?.[0].role === message.role && previous[0].run_id === message.run_id) previous.push(message);
    else grouped.push([message]);
  }
  return grouped;
}

export function KickChat() {
  const { snapshot, initialSequence, error: connectionError, refresh } = usePersonalChat();
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState<Submission | null>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const composerPosition = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const firstScroll = useRef(true);
  const scrollTarget = useRef<number | null>(null);
  const previousScrollTop = useRef(0);
  const manualScroll = useRef(false);
  const chatId = snapshot?.conversation.id;
  const latestRun = snapshot?.runs.at(-1);
  const activeRun =
    snapshot?.runs.find((run) => ["running", "waiting"].includes(run.status)) ??
    snapshot?.runs.find((run) => run.status === "queued");
  const active = Boolean(activeRun);
  const lastRunFailed = latestRun?.status === "failed" || latestRun?.status === "interrupted";
  const messageGroups = groups(snapshot?.messages ?? []);
  const lastMessage = snapshot?.messages.at(-1);
  const typingInLastGroup = activeRun && lastMessage?.role === "assistant" && lastMessage.run_id === activeRun.id;
  const typingIndicator = active && (
    <MessageBubble>
      <span role="status" aria-label="Kick is working" className={styles.working}>
        • • •
      </span>
    </MessageBubble>
  );
  const canSend = Boolean(chatId && !busy && (text.trim() || files.length));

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
      const message = [item.text, ...attachments.map(({ path }) => `Attached file: ${path}`)]
        .filter(Boolean)
        .join("\n");
      if (message.length > 16_000) throw new Error("Shorten the message or remove an attachment.");
      for (const { file, path } of attachments) {
        await kickRequest("/artifacts?" + new URLSearchParams({ path }), { method: "PUT", body: file });
      }
      await kickRequest("/personal/messages", postJson({ id: item.id, text: message, mode: item.mode }));
      if (clearDraft) {
        setText((current) => (current.trim() === item.text ? "" : current));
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
      <div
        ref={transcript}
        className={styles.transcript}
        data-controls-visible={controlsVisible || undefined}
        onWheel={(event) => {
          if (event.deltaY !== 0) startManualScroll();
        }}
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
        }}
      >
        <div className={styles.messages} role="log" aria-label="Kick conversation" aria-live="polite">
          {snapshot && !snapshot.messages.length && (
            <div className={styles.group}>
              <MessageBubble>hey! i’m your personal agent.</MessageBubble>
            </div>
          )}
          {messageGroups.map((group, index) => (
            <div key={group[0].id} className={styles.group} data-role={group[0].role}>
              {group.map((message) => (
                <MessageBubble
                  key={message.id}
                  formatted={message.role === "assistant"}
                  tone={message.role === "user" ? "user" : "agent"}
                  enter={initialSequence !== null && message.seq > initialSequence}
                >
                  <MessageContent text={message.text} formatted={message.role === "assistant"} />
                </MessageBubble>
              ))}
              {typingInLastGroup && index === messageGroups.length - 1 && typingIndicator}
            </div>
          ))}
          {((active && !typingInLastGroup) || error || connectionError || (!active && lastRunFailed)) && (
            <div className={styles.group}>
              {!typingInLastGroup && typingIndicator}
              {connectionError && <RetryButton message={connectionError} onClick={refresh} />}
              {error && (
                <RetryButton
                  message={error}
                  onClick={() => (failed ? void send(failed, true) : active ? void stop() : refresh())}
                />
              )}
              {!active && !error && latestRun && lastRunFailed && (
                <RetryButton message={latestRun.error ?? "The run was interrupted."} onClick={retryRun} />
              )}
            </div>
          )}
        </div>
      </div>
      <div
        ref={composerPosition}
        className={styles.composerPosition}
        data-controls-visible={controlsVisible || undefined}
      >
        <form className={styles.composer} onSubmit={submit}>
          <div className={styles.controls} data-hidden={!controlsVisible || undefined} inert={!controlsVisible}>
            <div className={styles.options}>
              {chatId && <ComputerMode key={chatId} chatId={chatId} controlsVisible={controlsVisible} />}
              {snapshot?.model && <ModelPicker model={snapshot.model} visible={controlsVisible} refresh={refresh} />}
            </div>
            <Rounded>
              {active ? (
                <button
                  type="button"
                  className={`${styles.control} ${styles.iconControl}`}
                  aria-label="Stop"
                  onClick={() => void stop()}
                  disabled={stopping || Boolean(activeRun?.stop_requested)}
                >
                  <KickIcon name="stop" />
                </button>
              ) : (
                <button
                  type="submit"
                  className={`${styles.control} ${styles.iconControl}`}
                  aria-label="Send"
                  disabled={!canSend}
                >
                  <KickIcon name="play" />
                </button>
              )}
            </Rounded>
          </div>
          {!!files.length && (
            <div className={styles.attachments}>
              {files.map((file, index) => (
                <Rounded key={index} radius={21}>
                  <button
                    type="button"
                    className={styles.control}
                    aria-label={`Remove ${file.name}`}
                    onClick={() => setFiles((current) => current.filter((_, n) => n !== index))}
                  >
                    {file.name} ×
                  </button>
                </Rounded>
              ))}
            </div>
          )}
          <Rounded radius={25}>
            <div className={styles.composerBar}>
              <input
                ref={attachmentInput}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  const next = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  setFiles((current) => [...current, ...next]);
                }}
              />
              <Rounded>
                <button
                  type="button"
                  className={styles.attachment}
                  aria-label="Attach files"
                  onClick={() => attachmentInput.current?.click()}
                  disabled={!chatId}
                >
                  <KickIcon name="clip" />
                </button>
              </Rounded>
              <Rounded radius={21}>
                <textarea
                  aria-label="Message"
                  enterKeyHint="send"
                  placeholder="Message…"
                  rows={1}
                  maxLength={16_000}
                  value={text}
                  onChange={(event) => setText(event.currentTarget.value)}
                  onFocus={showControls}
                  onClick={showControls}
                  onKeyDown={composerKeyDown}
                  className={styles.input}
                />
              </Rounded>
            </div>
          </Rounded>
        </form>
      </div>
    </>
  );
}
