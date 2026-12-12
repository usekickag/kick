import { normalizeEmail } from "../email";

async function verified(token: unknown, hostname: string, env: Env) {
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  // Vite removes the local simulator from production builds.
  if (import.meta.env.DEV === true && (hostname === "localhost" || hostname === "127.0.0.1") && !env.TURNSTILE_SECRET) {
    return token === "local-preview";
  }
  const hosts = env.TURNSTILE_HOSTNAMES.split(",").map((host) => host.trim());
  if (!env.TURNSTILE_SECRET || !hosts.includes(hostname)) return false;
  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) return false;
  const result = await response.json<{ success: boolean; action?: string; hostname?: string }>();
  return result.success === true && result.action === "waitlist" && result.hostname === hostname;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/api/waitlist") return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
      return new Response(null, { status: 415 });
    }
    const length = Number(request.headers.get("content-length"));
    if (!length || length > 4096) return new Response(null, { status: 413 });

    try {
      const { success } = await env.SIGNUPS.limit({ key: request.headers.get("CF-Connecting-IP") ?? "local" });
      if (!success) return new Response(null, { status: 429, headers: { "Retry-After": "60" } });

      const data = await request.json<{ email?: unknown; token?: unknown }>().catch(() => null);
      const email = normalizeEmail(data?.email);
      if (!email) return new Response(null, { status: 400 });
      if (!(await verified(data?.token, url.hostname, env))) return new Response(null, { status: 403 });

      await env.DB.prepare("INSERT INTO waitlist (email) VALUES (?) ON CONFLICT(email) DO NOTHING").bind(email).run();
      return new Response(null, { status: 204 });
    } catch {
      console.error({ event: "waitlist_unavailable" });
      return new Response(null, { status: 503 });
    }
  },
} satisfies ExportedHandler<Env>;
