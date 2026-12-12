"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { KickRequestError, kickRequest } from "./api";
import type { Snapshot } from "./api";

export function usePersonalChat() {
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

    function connect(current: Snapshot) {
      stream?.close();
      stream = new EventSource(`/api/kick/conversations/${current.conversation.id}/events?after=${current.cursor}`);
      stream.onopen = () => { clearTimeout(retry); void sync(); };
      stream.onmessage = (event: MessageEvent<string>) => {
        const { type } = JSON.parse(event.data) as { type: string };
        if (type === "message.created" || type === "steering.applied" || type === "model.changed" || type.startsWith("run.")) void sync();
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
          setInitialSequence((sequence) => sequence ?? current.messages.at(-1)?.seq ?? 0);
          setSnapshot(current);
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
  }, []);

  return { snapshot, initialSequence, error, modelSaved, refresh: useCallback(() => refresh.current(), []) };
}
