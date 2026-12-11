import { createHash, createHmac, randomBytes } from "node:crypto";
import { secret } from "../../../packages/core/src/credentials.ts";
import { maxPasswordRequestBytes, parsePasswordHash } from "./password.mts";

const cookieName = "kick_session";
const sessionSeconds = 12 * 60 * 60;
const sessionLimit = 64;

type Session = { expiresAt: number; configKey: string; abort: AbortController };
// App Router can load the login and proxy handlers in separate bundles in the same process.
const web = globalThis as typeof globalThis & { kickBrowserSessions?: Map<string, Session> };
const sessions = web.kickBrowserSessions ??= new Map<string, Session>();

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export function browserConfig(request: Request) {
  const configuredOrigin = process.env.KICK_WEB_ORIGIN?.trim();
  const host = request.headers.get("host") ?? new URL(request.url).host;
  let origin: URL;
  try {
    origin = new URL(configuredOrigin || "http://" + host);
  } catch {
    return undefined;
  }
  if (!["http:", "https:"].includes(origin.protocol) || origin.host !== host ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash ||
      (!configuredOrigin && !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname))) {
    return undefined;
  }
  const supplied = request.headers.get("origin");
  if ((supplied && supplied !== origin.origin) || request.headers.get("sec-fetch-site") === "cross-site") {
    return undefined;
  }
  if (request.method !== "GET" && request.method !== "HEAD" && supplied !== origin.origin) {
    return undefined;
  }
  return { origin, secure: origin.protocol === "https:" };
}

export function credentials() {
  const apiToken = secret("KICK_API_TOKEN");
  const encoded = secret("KICK_WEB_PASSWORD_HASH");
  if (!apiToken || !encoded) return undefined;
  const passwordHash = parsePasswordHash(encoded);
  if (!passwordHash) return undefined;
  const configKey = createHmac("sha256", apiToken).update("kick browser session\0").update(encoded).digest("hex");
  return { apiToken, passwordHash, configKey };
}

export function sessionCookie(config: { secure: boolean }, value = "") {
  return cookieName + "=" + value + "; Path=/api; HttpOnly; SameSite=Strict; Max-Age=" +
    (value ? sessionSeconds : 0) + (config.secure ? "; Secure" : "");
}

export function cookieValue(request: Request, name: string) {
  return request.headers.get("cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(name + "="))?.slice(name.length + 1);
}

export function sessionJson(body: object, status = 200, ...cookies: string[]) {
  const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return Response.json(body, { status, headers });
}

function sessionId(request: Request) {
  const value = cookieValue(request, cookieName);
  return value && /^[\w-]{43}$/.test(value) ? digest(value).toString("hex") : undefined;
}

function revoke(id: string) {
  const session = sessions.get(id);
  sessions.delete(id);
  session?.abort.abort();
}

export function endSession(request: Request) {
  const id = sessionId(request);
  if (id) revoke(id);
}

export function startSession(request: Request, configKey: string) {
  endSession(request);
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.expiresAt <= now || session.configKey !== configKey) revoke(id);
  }
  const oldest = sessions.keys().next().value;
  if (sessions.size >= sessionLimit && oldest) revoke(oldest);
  const value = randomBytes(32).toString("base64url");
  sessions.set(digest(value).toString("hex"), {
    expiresAt: now + sessionSeconds * 1000, configKey, abort: new AbortController(),
  });
  return value;
}

export function activeSession(request: Request, configKey: string) {
  const id = sessionId(request);
  if (!id) return undefined;
  const session = sessions.get(id);
  if (session && (session.expiresAt <= Date.now() || session.configKey !== configKey)) {
    revoke(id);
    return undefined;
  }
  return session;
}

export async function readSessionJson(request: Request, maxBytes: number): Promise<unknown> {
  if (!request.body || request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return undefined;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
}

export async function readPassword(request: Request) {
  const body = await readSessionJson(request, maxPasswordRequestBytes);
  if (body && typeof body === "object" && "password" in body && typeof body.password === "string") {
    return body.password;
  }
}
