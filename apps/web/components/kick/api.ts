import type { AgentChat, Run, SnapshotMessage } from "../../../../packages/core/src/chat.ts";
import type { ModelInfo } from "../../../../packages/core/src/model.ts";
import type { ProviderInfo } from "../../../../packages/core/src/model-providers.ts";

export type Snapshot = {
  conversation: AgentChat;
  cursor: number;
  messages: SnapshotMessage[];
  runs: (Run & { created_at: number; finished_at: number | null; error: string | null })[];
  model: ModelInfo | null;
  providers: ProviderInfo[];
};

export type DirectStatus = {
  online: boolean;
  grant: { id: string; expiresAt: number; minutes: number; active: boolean } | null;
  finishing: { id: string }[];
};

export class KickRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function kickRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch("/api/kick" + path, { ...init, cache: "no-store" });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new KickRequestError(response.status, body?.error ?? `HTTP ${response.status} ${response.statusText}`);
  }
  return response.json() as Promise<T>;
}

export function postJson(body: object): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}
