import { createHash } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, streamText, tool } from "ai";
import type { ModelMessage, ToolSet } from "ai";
import type { ZodType } from "zod";
import { configuredProviders } from "./model-providers.ts";
import type { Provider, ProviderInfo } from "./model-providers.ts";
import type { Db } from "./database.ts";
import { HttpError } from "./http.ts";
import type { CatalogModel, Effort } from "./model-catalog.ts";

export type ToolDefinition = { description: string; inputSchema: ZodType };
export type ModelCall = { toolCallId: string; toolName: string; input: unknown };
export type ModelStep = {
  text: string;
  calls: ModelCall[];
  messages: ModelMessage[];
};
export type ModelDriver = (
  input: {
    system: string; messages: ModelMessage[]; tools: Record<string, ToolDefinition>; signal: AbortSignal;
    onTextDelta?: (text: string) => void;
  },
) => Promise<ModelStep>;

const providerFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error" });

export function modelFromEnv(name = process.env.KICK_MODEL?.trim(), effort?: Effort): ModelDriver {
  return createDriver(configuredProviders().get(), name, effort);
}

function createDriver(connection: Provider, name: string | undefined, effort?: Effort): ModelDriver {
  const { type: provider, baseURL, apiKey, router } = connection;
  if (!name) throw new Error("Set KICK_MODEL in .env to a model that supports tools");
  if ((provider === "openai" || router) && !apiKey) throw new Error("Set the model provider API key in .env");
  const toggle = effort === "on" || effort === "off";
  if (toggle && !router) throw new Error("Reasoning toggles require OpenRouter");
  const reasoning = toggle ? { enabled: effort === "on" } : { effort };
  const nativeOpenAI = provider === "openai" && !toggle;
  const model = nativeOpenAI
    ? createOpenAI({ apiKey, baseURL, fetch: providerFetch })(name)
    : createOpenAICompatible({
      name: "kick-compatible", baseURL, apiKey, fetch: providerFetch,
      transformRequestBody: effort ? body => ({
        ...body, ...(router ? { reasoning } : { reasoning_effort: effort }),
      }) : undefined,
    })(name);
  return async ({ system, messages, tools, signal, onTextDelta }) => {
    if (router && messages.some(message => message.role === "user" && Array.isArray(message.content)
      && message.content.some(part => part.type === "file" && part.mediaType.startsWith("image/")))) {
      const catalog = await connection.catalog().catch(() => undefined);
      signal.throwIfAborted();
      if (catalog?.find(item => item.id === name)?.imageInput === false) {
        throw new HttpError(400, "This model can’t see images. Choose a model with image input and retry.");
      }
    }
    const definitions: ToolSet = {};
    for (const [name, definition] of Object.entries(tools)) {
      definitions[name] = tool(definition);
    }

    const options = {
      model, system, messages, tools: definitions, maxRetries: 0,
      providerOptions: nativeOpenAI && effort ? { openai: { reasoningEffort: effort } } : undefined,
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    };
    if (onTextDelta) {
      let failed = false;
      const result = streamText({ ...options, onError: () => { failed = true; } });
      for await (const delta of result.textStream) onTextDelta(delta);
      if (failed) throw new Error("The model stream failed");
      const [text, calls, response] = await Promise.all([result.text, result.toolCalls, result.response]);
      return {
        text,
        calls: calls.map(({ toolName, toolCallId, input }) => ({ toolName, toolCallId, input })),
        messages: response.messages,
      };
    }
    const result = await generateText(options);
    return {
      text: result.text,
      calls: result.toolCalls.map(({ toolName, toolCallId, input }) => ({ toolName, toolCallId, input })),
      messages: result.response.messages,
    };
  };
}

export type ModelInfo = { name: string; provider: string; providerId: string; router?: boolean; effort?: Effort };
export type ModelSelection = {
  providers: ProviderInfo[];
  saveKey: ReturnType<typeof configuredProviders>["saveKey"];
  info(): ModelInfo;
  catalog(providerId?: string): Promise<CatalogModel[]>;
  select(name: string, effort?: Effort, providerId?: string): ModelInfo;
  driver(): ModelDriver;
};

export function modelSelection(db: Db, fallback?: { info: ModelInfo; driver: ModelDriver }): ModelSelection {
  const providers = configuredProviders(db);
  const defaultName = process.env.KICK_MODEL?.trim() || "";
  function source(id: string) {
    const { type, baseURL } = providers.get(id);
    // Keep the original fingerprint for existing single-provider installations.
    return createHash("sha256").update(JSON.stringify([
      type, id === "default" && type === "openai" ? null : baseURL, defaultName,
    ])).digest("hex");
  }
  function selected(): ModelInfo {
    const row = db.get<{ provider_id: string; name: string; effort: Effort | null; source: string }>(
      "SELECT provider_id, name, effort, source FROM model_selection WHERE slot = 1",
    );
    const saved = row && providers.list.some(p => p.id === row.provider_id) && source(row.provider_id) === row.source ? row : undefined;
    const providerId = saved?.provider_id ?? "default";
    const { type, router } = providers.get(providerId);
    return {
      name: saved?.name ?? defaultName, provider: type, providerId,
      ...(router && { router }), ...(saved?.effort && { effort: saved.effort }),
    };
  }
  let cached: { providerId: string; name: string; effort?: Effort; model: ModelDriver } | undefined;

  function driverFor({ name, effort, providerId }: Pick<ModelInfo, "name" | "effort" | "providerId">) {
    if (cached?.name === name && cached.effort === effort && cached.providerId === providerId) return cached.model;
    const model = createDriver(providers.get(providerId), name, effort);
    cached = { providerId, name, effort, model };
    return model;
  }

  return {
    get providers() { return providers.list; },
    async saveKey(input) {
      const info = await providers.saveKey(input);
      cached = undefined;
      return info;
    },
    catalog: (id = selected().providerId) => providers.get(id).catalog(),
    info() {
      const info = selected();
      return !info.name && fallback ? fallback.info : info;
    },
    driver() {
      const info = selected();
      if (!info.name && fallback) return fallback.driver;
      if (!info.name) throw new HttpError(409, "Choose a model in Settings under Providers & Models.");
      if ((info.router || info.provider === "openai") && !providers.get(info.providerId).apiKey) {
        throw new HttpError(409, "Add a provider key in Settings under Providers & Models.");
      }
      return driverFor(info);
    },
    select(name, effort, providerId = selected().providerId) {
      try { driverFor({ name, effort, providerId }); }
      catch (error) { throw new HttpError(409, error instanceof Error ? error.message : "Kick’s model provider is unavailable."); }
      db.run(`INSERT INTO model_selection (slot, source, provider_id, name, effort) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(slot) DO UPDATE SET source = excluded.source, provider_id = excluded.provider_id,
        name = excluded.name, effort = excluded.effort`, source(providerId), providerId, name, effort ?? null);
      return selected();
    },
  };
}
