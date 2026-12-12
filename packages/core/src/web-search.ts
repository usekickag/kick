import { parse } from "node-html-parser";
import { z } from "zod";
import { HttpError } from "./http.ts";

const endpoint = "https://html.duckduckgo.com/html/";
const cacheDuration = 15 * 60_000;
const maxPageBytes = 512 * 1024;
const maxResults = 10;

export const webSearchInput = z.object({
  query: z.string().trim().min(1).max(300).describe("A concise public search query."),
  count: z.number().int().min(1).max(maxResults).default(5).describe("How many results to return."),
  region: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z]{2}-[a-z]{2}$/)
    .optional()
    .describe("Optional DuckDuckGo region such as us-en."),
});

type SearchResult = { title: string; url: string; snippet: string };
const cache = new Map<string, { expiresAt: number; results: SearchResult[] }>();

function compact(text: string, limit: number) {
  return text.replace(/\s+/gu, " ").trim().slice(0, limit).toWellFormed();
}

function resultUrl(href: string) {
  if (!/^(?:https?:\/\/|\/\/|\/l\/?\?)/i.test(href.trim())) return undefined;
  try {
    let url = new URL(href, endpoint);
    if (["duckduckgo.com", "html.duckduckgo.com"].includes(url.hostname) && /^\/l\/?$/.test(url.pathname)) {
      const target = url.searchParams.get("uddg");
      if (!target) return undefined;
      url = new URL(target);
    }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href.length > 1024) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

async function readHtml(response: Response) {
  if (!response.body) throw new HttpError(502, "DuckDuckGo returned an empty search page.");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(parts).toString("utf8");
      bytes += value.byteLength;
      if (bytes > maxPageBytes) {
        void reader.cancel().catch(() => {});
        throw new HttpError(502, "DuckDuckGo returned an oversized search page.");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function searchWeb({ query, count, region }: z.infer<typeof webSearchInput>, signal: AbortSignal) {
  signal.throwIfAborted();
  const url = new URL(endpoint);
  url.searchParams.set("q", query);
  url.searchParams.set("kp", "-1");
  if (region) url.searchParams.set("kl", region);
  const key = url.href;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return { source: "duckduckgo", results: cached.results.slice(0, count) };
  }

  let html: string;
  try {
    const response = await fetch(url, {
      headers: { accept: "text/html", "user-agent": "Kick/0.1 (web search)" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    });
    if (response.status === 202 || response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new HttpError(503, "DuckDuckGo temporarily blocked this search. Try again later.");
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new HttpError(502, `DuckDuckGo search failed with HTTP ${response.status}.`);
    }
    html = await readHtml(response);
  } catch (issue) {
    signal.throwIfAborted();
    if (issue instanceof HttpError) throw issue;
    throw new HttpError(502, "Couldn’t reach DuckDuckGo for web search.");
  }

  const page = parse(html);
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const card of page.querySelectorAll(".result")) {
    if (card.classList.contains("result--ad")) continue;
    const link = card.querySelector(".result__a");
    const address = resultUrl(link?.getAttribute("href") ?? "");
    const title = compact(link?.text ?? "", 160);
    if (!address || !title || seen.has(address)) continue;
    const snippet = compact(card.querySelector(".result__snippet")?.text ?? "", 300);
    results.push({ title, url: address, snippet });
    seen.add(address);
    if (results.length >= maxResults) break;
  }
  if (!results.length && page.querySelector("#challenge-form, form[action*='anomaly.js'], .g-recaptcha")) {
    throw new HttpError(503, "DuckDuckGo requires a verification challenge for this search.");
  }
  if (!results.length && !page.querySelector(".no-results, .result--no-result")) {
    throw new HttpError(502, "DuckDuckGo returned a search page Kick couldn’t read.");
  }

  cache.delete(key);
  const oldest = cache.keys().next().value;
  if (cache.size >= 128 && oldest) cache.delete(oldest);
  cache.set(key, { expiresAt: Date.now() + cacheDuration, results });
  return { source: "duckduckgo", results: results.slice(0, count) };
}
