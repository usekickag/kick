import { z } from "zod";
import { secret } from "./credentials.ts";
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

export type ProviderInfo = { id: string; title: string; icon?: keyof typeof brands; manual: boolean };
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

export function configuredProviders() {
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
  for (const settings of [primary.data, ...additional]) {
    if (entries.has(settings.id)) throw new Error("Duplicate model provider ID: " + settings.id);
    entries.set(settings.id, createProvider(settings));
  }

  return {
    list: [...entries.values()].map(item => item.info),
    get(id = "default") {
      const entry = entries.get(id);
      if (!entry) throw new HttpError(400, "Unknown model provider.");
      return entry;
    },
  };
}
