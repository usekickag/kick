"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { KickRequestError, kickRequest } from "./api";
import type { Snapshot } from "./api";

export function usePersonalChat(beforeRemoval: (removed: number[]) => Promise<void>) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [initialSequence, setInitialSequence] = useState<number | null>(null);
  const [error, setError] = useState("");
  const refresh = useRef<() => void>(() => {});
  const modelRevision = useRef(0);
  const modelSaved = useCallback((model: NonNullable<Snapshot["model"]>) => {
    modelRevision.current++;
    setSnapshot(current => current && { ...current, model });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let stream: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let refreshing = false;
    let refreshAgain = false;
    let previous: number[] = [];

    function connect(current: Snapshot) {
      stream?.close();
      stream = new EventSource(`/api/kick/conversations/${current.conversation.id}/events?after=${current.cursor}`);
      stream.onopen = () => { clearTimeout(retry); void sync(); };
      stream.onmessage = (event: MessageEvent<string>) => {
        const { type } = JSON.parse(event.data) as { type: string };
        if (type.startsWith("message.") || type === "steering.applied" || type === "model.changed" || type.startsWith("run.")) void sync();
      };
      stream.onerror = () => {
        setError("Connection lost");
        clearTimeout(retry);
        retry = setTimeout(() => void sync(), 1500);
      };
    }

    async function sync() {
      if (refreshing) { refreshAgain = true; return; }
      refreshing = true;
      try {
        do {
          refreshAgain = false;
          const revision = modelRevision.current;
          const current = await kickRequest<Snapshot>("/personal", { signal: controller.signal });
          if (controller.signal.aborted) return;
          if (revision !== modelRevision.current) {
            refreshAgain = true;
            continue;
          }
          // A delete can arrive via the event stream before the DELETE request returns.
          const sequences = current.messages.map(message => message.seq);
          if (previous.some((seq, index) => sequences[index] !== seq)) {
            const remaining = new Set(sequences);
            await beforeRemoval(previous.filter(seq => !remaining.has(seq)));
            if (controller.signal.aborted) return;
            // Regrouping can remount surviving bubbles. Only new messages should enter.
            setInitialSequence(previous.at(-1)!);
          } else {
            setInitialSequence(sequence => sequence ?? sequences.at(-1) ?? 0);
          }
          previous = sequences;
          const modelChanged = revision !== modelRevision.current;
          setSnapshot(latest => latest && modelChanged ? { ...current, model: latest.model } : current);
          setError("");
          if (!stream || stream.readyState === EventSource.CLOSED) connect(current);
        } while (refreshAgain);
      } catch (issue) {
        if (controller.signal.aborted) return;
        if (issue instanceof KickRequestError && issue.status === 401) {
          stream?.close();
          window.location.replace("/sign-in");
          return;
        }
        setError(issue instanceof Error ? issue.message : "Couldn’t load Kick.");
      } finally {
        refreshing = false;
      }
    }

    refresh.current = () => void sync();
    void sync();
    return () => {
      controller.abort();
      stream?.close();
      clearTimeout(retry);
    };
  }, [beforeRemoval]);

  return { snapshot, initialSequence, error, modelSaved, refresh: useCallback(() => refresh.current(), []) };
}
