import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { requiredSecret, secret } from "./credentials.ts";
import type { Db } from "./database.ts";
import { HttpError } from "./http.ts";
import { modelCatalog, modelId } from "./model-catalog.ts";

export const providerId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const baseURL = z.url({ protocol: /^https?$/ }).refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
});
const config = z.object({
  id: providerId,
  title: z.string().trim().min(1).max(64).optional(),
  type: z.enum(["openai", "compatible"]).default("compatible"),
  baseURL,
  apiKey: z.string().trim().optional(),
  models: z.array(modelId).min(1).optional(),
}).strict();

const brands = {
  openai: "ChatGPT", openrouter: "OpenRouter", deepseek: "DeepSeek",
  alibabacloud: "Alibaba", xiaomi: "MiMo", googlegemini: "Google AI Studio",
  mistralai: "Mistral", perplexity: "Perplexity", claude: "Claude",
};
const hosts: Record<string, keyof typeof brands> = {
  "api.openai.com": "openai", "openrouter.ai": "openrouter", "api.deepseek.com": "deepseek",
  "dashscope.aliyuncs.com": "alibabacloud", "dashscope-intl.aliyuncs.com": "alibabacloud",
  "api.xiaomimimo.com": "xiaomi", "generativelanguage.googleapis.com": "googlegemini",
  "api.mistral.ai": "mistralai", "api.perplexity.ai": "perplexity", "api.anthropic.com": "claude",
};

// Settings can only send a new key to one of these fixed endpoints. Arbitrary URLs stay in server config.
const endpoints = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com",
  alibabacloud: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  xiaomi: "https://api.xiaomimimo.com/v1",
  googlegemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  mistralai: "https://api.mistral.ai/v1",
} as const;
type Preset = keyof typeof endpoints;
export const keyInput = z.strictObject({
  preset: z.enum(Object.keys(endpoints) as Preset[]),
  apiKey: z.string().trim().min(1).max(4096).regex(/^[!-~]+$/),
});
export const providerPresets = keyInput.shape.preset.options.map(id => ({
  id, title: id === "openai" ? "OpenAI" : brands[id],
}));

function encryptionKey() {
  return createHmac("sha256", requiredSecret("KICK_API_TOKEN")).update("kick provider keys v1").digest();
}

function encrypt(preset: Preset, apiKey: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(endpoints[preset]));
  const ciphertext = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decrypt(preset: Preset, encrypted: string) {
  const data = Buffer.from(encrypted, "base64");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(endpoints[preset]));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}

export type ProviderInfo = { id: string; title: string; icon?: keyof typeof brands; manual: boolean; revision?: string };
export type Provider = ReturnType<typeof createProvider>;

function createProvider(settings: z.output<typeof config>) {
  const { id, title, type, baseURL, apiKey, models } = settings;
  const host = new URL(baseURL).hostname;
  const icon = Object.hasOwn(hosts, host) ? hosts[host] : undefined;
  const router = icon === "openrouter";
  const label = icon ? brands[icon] : id === "default" ? "OpenAI compatible" : id;
  const info: ProviderInfo = { id, title: title ?? label, icon, manual: !icon && !models };
  const discover = modelCatalog(baseURL, apiKey, router);
  const allow = models && new Set(models);

  async function catalog() {
    const items = await discover();
    return allow ? items.filter(item => allow.has(item.id)) : items;
  }

  return { info, type, baseURL, apiKey, router, catalog };
}

export function configuredProviders(db?: Db) {
  const type = process.env.KICK_MODEL_PROVIDER?.trim() || "openai";
  const primaryURL = type === "openai"
    ? process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1"
    : process.env.KICK_MODEL_BASE_URL?.trim();
  const primary = config.safeParse({
    id: "default", type, baseURL: primaryURL, apiKey: secret("KICK_MODEL_API_KEY"),
    title: process.env.KICK_MODEL_PROVIDER_TITLE?.trim() || undefined,
    models: process.env.KICK_MODEL_IDS?.trim() ? process.env.KICK_MODEL_IDS.split(",") : undefined,
  });
  if (!primary.success) throw new Error("Check KICK_MODEL_PROVIDER and KICK_MODEL_BASE_URL in .env");
  const extra = secret("KICK_MODEL_PROVIDERS");
  let additional: z.output<typeof config>[] = [];
  if (extra) {
    try {
      additional = z.array(config).max(32).parse(JSON.parse(extra));
    } catch {
      throw new Error("Invalid KICK_MODEL_PROVIDERS. Check the provider settings in .env.");
    }
  }
  const entries = new Map<string, Provider>();
  const configured = [primary.data, ...additional];
  for (const settings of configured) {
    if (entries.has(settings.id)) throw new Error("Duplicate model provider ID: " + settings.id);
    entries.set(settings.id, createProvider(settings));
  }

  function connection(preset: Preset, apiKey: string) {
    const url = endpoints[preset];
    const existing = configured.find(item => item.baseURL.replace(/\/+$/, "") === url);
    const id = "settings-" + preset;
    if (!existing && configured.some(item => item.id === id)) throw new HttpError(409, "Provider ID already in use.");
    const provider = createProvider(existing ? { ...existing, apiKey } : {
      id, apiKey, baseURL: url, type: preset === "openai" ? "openai" : "compatible",
    });
    provider.info.revision = randomUUID();
    return provider;
  }

  if (db) {
    for (const row of db.all<{ preset: string; encrypted: string }>("SELECT * FROM provider_keys ORDER BY rowid")) {
      if (!Object.hasOwn(endpoints, row.preset)) continue;
      const preset = row.preset as Preset;
      try {
        const provider = connection(preset, decrypt(preset, row.encrypted));
        entries.set(provider.info.id, provider);
      } catch {
        console.warn("Could not unlock a saved provider. Re-enter its key in Settings.", preset);
      }
    }
  }

  return {
    get list() { return [...entries.values()].map(item => item.info); },
    async saveKey({ preset, apiKey }: z.infer<typeof keyInput>) {
      if (!db) throw new HttpError(409, "Provider storage is unavailable.");
      const provider = connection(preset, apiKey);
      // The public OpenRouter catalog alone doesn't establish that the key is valid.
      if (preset === "openrouter") {
        const check = await fetch(endpoints.openrouter + "/key", {
          headers: { authorization: "Bearer " + apiKey }, redirect: "error", signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined);
        await check?.body?.cancel().catch(() => {});
        if (!check?.ok) throw new HttpError(400, "Couldn’t verify this OpenRouter key.");
      }
      const items = await provider.catalog().catch(() => {
        throw new HttpError(400, "Couldn’t load the model list. Check the provider and API key.");
      });
      if (!items.length) throw new HttpError(400, "This key returned no compatible models.");
      db.run(`INSERT INTO provider_keys VALUES (?, ?) ON CONFLICT(preset) DO UPDATE SET encrypted = excluded.encrypted`,
        preset, encrypt(preset, apiKey));
      entries.set(provider.info.id, provider);
      return provider.info;
    },
    get(id = "default") {
      const entry = entries.get(id);
      if (!entry) throw new HttpError(400, "Unknown model provider.");
      return entry;
    },
  };
}
