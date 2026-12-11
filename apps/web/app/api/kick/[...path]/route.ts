import { activeSession, browserConfig, credentials } from "../../../../lib/session.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path: string[] }> };

async function proxy(request: Request, context: Context) {
  const { path } = await context.params;
  if (path.some((part) => !part || part === "." || part === ".." || /[/\\%\p{Cc}]/u.test(part))) {
    return Response.json({ error: "Invalid API path" }, { status: 400 });
  }
  const upstream = new URL(process.env.KICK_WORKER_URL ?? "http://127.0.0.1:4311");
  upstream.pathname = "/" + path.map(encodeURIComponent).join("/");
  upstream.search = new URL(request.url).search;
  const headers = new Headers();
  for (const name of ["authorization", "content-type", "last-event-id"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const method = request.method;
  let signal = request.signal;
  if (!headers.has("authorization") && !(path.length === 1 && path[0] === "health" && method === "GET")) {
    const origin = browserConfig(request);
    if (!origin || path[0] === "bridge") {
      return Response.json({ error: "Authentication required" }, { status: 401 });
    }
    const auth = credentials();
    const session = auth && activeSession(request, auth.configKey);
    if (!auth || !session) return Response.json({ error: "Authentication required" }, { status: 401 });
    headers.set("authorization", "Bearer " + auth.apiToken);
    signal = AbortSignal.any([
      signal, session.abort.signal, AbortSignal.timeout(Math.max(1, session.expiresAt - Date.now())),
    ]);
  }
  const body = method === "GET" || method === "HEAD" || !request.body
    ? undefined
    : request.body;

  let upstreamResponse: Response;
  try {
    const init: RequestInit & { duplex?: "half" } = {
      method, headers, body, signal, cache: "no-store", redirect: "error",
    };
    if (body) init.duplex = "half";
    upstreamResponse = await fetch(upstream, init);
  } catch {
    return Response.json({ error: "Kick worker is unavailable" }, { status: 502 });
  }

  const responseHeaders = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
  for (const name of ["content-type", "content-disposition", "cache-control", "x-accel-buffering"]) {
    const value = upstreamResponse.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    headers: responseHeaders,
  });
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE };
