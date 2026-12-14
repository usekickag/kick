import { z } from "zod";
import { HttpError } from "./http.ts";

export const modelId = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}]+$/u);
const providerEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
// Off and On are local slider choices, never values for the provider's effort field.
export const effortLevels = [...providerEfforts, "off", "on"] as const;
export type Effort = typeof effortLevels[number];
export type CatalogModel = {
  id: string;
  label: string;
  efforts: Effort[];
  defaultEffort?: Effort;
  imageInput?: boolean;
  free?: boolean;
};

const entry = z.object({
  id: modelId,
  name: z.string().optional().catch(undefined),
  supported_parameters: z.array(z.string()).optional().catch(undefined),
  architecture: z.object({
    output_modalities: z.array(z.string()).optional(),
    input_modalities: z.array(z.string()).optional(),
  }).optional().catch(undefined),
  reasoning: z.object({
    supported_efforts: z.array(z.string()).optional(),
    default_effort: z.string().optional(),
    default_enabled: z.boolean().optional(),
    mandatory: z.boolean().optional(),
  }).optional().catch(undefined),
  pricing: z.object({
    prompt: z.string().optional(),
    completion: z.string().optional(),
  }).optional().catch(undefined),
});

export function parseCatalog(payload: unknown, router: boolean): CatalogModel[] {
  const { data } = z.object({ data: z.array(z.unknown()) }).parse(payload);
  const models = new Map<string, CatalogModel>();
  for (const item of data) {
    const parsed = entry.safeParse(item);
    if (!parsed.success) continue;
    const { id, name, supported_parameters, architecture, reasoning, pricing } = parsed.data;
    if (models.has(id) || (router && id.endsWith(":batch"))) continue;
    if (supported_parameters && !supported_parameters.includes("tools")) continue;
    if (architecture?.output_modalities && !architecture.output_modalities.includes("text")) continue;
    const toggle = router && reasoning?.mandatory === false && !reasoning.supported_efforts?.length
      && supported_parameters?.includes("reasoning");
    const efforts: Effort[] = toggle ? ["off", "on"] : providerEfforts.filter(level => reasoning?.supported_efforts?.includes(level)
      && !(level === "none" && reasoning.mandatory));
    const preferred = reasoning?.default_enabled === false && efforts.includes("none") ? "none" : reasoning?.default_effort;
    // OpenRouter omits default_enabled for MiMo V2.6, which enables thinking by default.
    const enabled = reasoning?.default_enabled ?? /^xiaomi\/mimo-v2\.6-(flash|pro)(-|:|$)/.test(id);
    const defaultEffort = toggle ? (enabled ? "on" : "off") : efforts.find(level => level === preferred);
    const label = router ? name?.replace(/^[^:]+:\s+/, "") : name;
    const prices = [pricing?.prompt, pricing?.completion].filter((price): price is string => price !== undefined);
    const free = prices.length > 0 && prices.every(price => price.trim() !== "" && Number(price) === 0);
    models.set(id, {
      id, label: label?.trim().slice(0, 200) || id, efforts, defaultEffort,
      ...(architecture?.input_modalities && { imageInput: architecture.input_modalities.includes("image") }),
      ...(free && { free }),
    });
  }
  return [...models.values()];
}

// Each provider connection owns a separate catalog cache, including after key changes.
export function modelCatalog(baseURL: string, apiKey: string | undefined, router: boolean) {
  let cached: CatalogModel[] | undefined;
  let expires = 0;
  let pending: Promise<CatalogModel[]> | undefined;

  async function load() {
    if (router && !apiKey) throw new HttpError(409, "Set KICK_MODEL_API_KEY to load your OpenRouter models.");
    try {
      const url = new URL(baseURL);
      url.pathname = url.pathname.replace(/\/+$/, "") + "/models";
      const response = await fetch(url, {
        headers: apiKey ? { Authorization: "Bearer " + apiKey } : {},
        redirect: "error", signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error();
      const models = parseCatalog(await response.json(), router);
      cached = models;
      expires = Date.now() + 300_000;
      return models;
    } catch {
      throw new HttpError(502, "Couldn’t load models. Reopen to retry.");
    }
  }

  return async () => {
    if (cached && Date.now() < expires) return cached;
    pending ??= load().finally(() => { pending = undefined; });
    return pending;
  };
}
