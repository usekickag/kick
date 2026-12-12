import { createHash } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, streamText, tool } from "ai";
import type { ModelMessage, ToolSet } from "ai";
import { z } from "zod";
import type { ZodType } from "zod";
import { secret } from "./credentials.ts";
import type { Db } from "./database.ts";
import { HttpError } from "./http.ts";

type ToolDefinition = { description: string; inputSchema: ZodType };
export type ModelCall = { toolCallId: string; toolName: string; input: unknown };
export type ModelStep = {
  text: string;
  calls: ModelCall[];
  messages: ModelMessage[];
};
export type ModelDriver = (input: {
  system: string;
  messages: ModelMessage[];
  tools: Record<string, ToolDefinition>;
  signal: AbortSignal;
  onTextDelta?: (text: string) => void;
}) => Promise<ModelStep>;

const httpUrl = z.url({ protocol: /^https?$/ });
const providerFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error" });
const providerName = () => process.env.KICK_MODEL_PROVIDER?.trim() || "openai";

export function modelFromEnv(name = process.env.KICK_MODEL?.trim()): ModelDriver {
  const provider = providerName();
  if (!name) throw new Error("Set KICK_MODEL in .env to a model that supports tools");
  if (provider !== "openai" && provider !== "compatible") {
    throw new Error("Set KICK_MODEL_PROVIDER to openai or compatible in .env");
  }
  const apiKey = secret("KICK_MODEL_API_KEY");
  if (provider === "openai" && !apiKey) throw new Error("Set KICK_MODEL_API_KEY in .env for OpenAI");
  const url = httpUrl.safeParse(process.env.KICK_MODEL_BASE_URL?.trim());
  if (provider === "compatible" && !url.success) {
    throw new Error("Set KICK_MODEL_BASE_URL to an HTTP(S) provider endpoint in .env");
  }
  const model =
    provider === "openai"
      ? createOpenAI({ apiKey, fetch: providerFetch })(name)
      : createOpenAICompatible({ name: "kick-compatible", baseURL: url.data!, apiKey, fetch: providerFetch })(name);
  return async ({ system, messages, tools, signal, onTextDelta }) => {
    const definitions: ToolSet = {};
    for (const [name, definition] of Object.entries(tools)) {
      definitions[name] = tool(definition);
    }

    const options = {
      model,
      system,
      messages,
      tools: definitions,
      maxRetries: 0,
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    };
    if (onTextDelta) {
      let failed = false;
      const result = streamText({
        ...options,
        onError: () => {
          failed = true;
        },
      });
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

export type ModelInfo = { name: string; provider: string };
export type ModelSelection = { info(): ModelInfo; select(name: string): ModelInfo; driver(): ModelDriver };

export function modelSelection(db: Db, fallback?: { info: ModelInfo; driver: ModelDriver }): ModelSelection {
  const provider = providerName();
  const defaultName = process.env.KICK_MODEL?.trim() || "";
  const source = createHash("sha256")
    .update(
      JSON.stringify([
        provider,
        provider === "compatible" ? process.env.KICK_MODEL_BASE_URL?.trim() : null,
        defaultName,
      ]),
    )
    .digest("hex");
  const selected = () =>
    db.get<{ name: string }>("SELECT name FROM model_selection WHERE slot = 1 AND source = ?", source)?.name ??
    defaultName;
  let cached: { name: string; model: ModelDriver } | undefined;

  function driverFor(name: string) {
    if (cached?.name === name) return cached.model;
    const model = modelFromEnv(name);
    cached = { name, model };
    return model;
  }

  const current = selected();
  if (current || !fallback) driverFor(current);

  return {
    info() {
      const name = selected();
      return !name && fallback ? fallback.info : { name, provider };
    },
    driver() {
      const name = selected();
      return !name && fallback ? fallback.driver : driverFor(name);
    },
    select(name) {
      try {
        driverFor(name);
      } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : "Kick’s model provider is unavailable.");
      }
      db.run(
        `INSERT INTO model_selection (slot, source, name) VALUES (1, ?, ?)
        ON CONFLICT(slot) DO UPDATE SET source = excluded.source, name = excluded.name`,
        source,
        name,
      );
      return { name, provider };
    },
  };
}
