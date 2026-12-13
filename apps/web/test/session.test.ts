import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as session from "../app/api/session/route.ts";
import * as proxy from "../app/api/kick/[...path]/route.ts";
import { hashPassword } from "../lib/password.mts";

const origin = "http://127.0.0.1:3000";
const password = "test-web-password-for-local-fixtures";
const apiToken = "test-api-token-for-local-fixtures";
const browserToken = "test-browser-token-for-local-fixtures";

test("browser sign-in verifies a file-backed salted hash and creates a same-origin session", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kick-auth-"));
  const file = join(dir, "web-password-hash");
  const hash = await hashPassword(password);
  assert.notEqual(await hashPassword(password), hash);
  writeFileSync(file, hash + "\n");
  const settings = { KICK_API_TOKEN: apiToken, KICK_API_TOKEN_FILE: undefined,
    KICK_WEB_AUTH_DATABASE: join(dir, "auth.db"),
    KICK_BROWSER_TOKEN: browserToken, KICK_BROWSER_TOKEN_FILE: undefined,
    KICK_WEB_PASSWORD: "unusable-env-fallback-password", KICK_WEB_PASSWORD_HASH_FILE: file, KICK_WEB_ORIGIN: undefined };
  const before = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  function apply(values: Record<string, string | undefined>) {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  apply(settings);
  t.after(() => {
    apply(before);
    rmSync(dir, { recursive: true, force: true });
  });

  function login(supplied: string, from = origin, to = origin) {
    return session.POST(new Request(to + "/api/session", {
      method: "POST",
      headers: { origin: from, "content-type": "application/json" },
      body: JSON.stringify({ password: supplied }),
    }));
  }
  function route(path: string[], init: RequestInit = {}) {
    const handler = init.method === "POST" ? proxy.POST : proxy.GET;
    return handler(new Request(origin + "/api/kick/" + path.join("/"), init), {
      params: Promise.resolve({ path }),
    });
  }

  const upstream = t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("cookie"), null);
    assert.equal(init?.redirect, "error");
    return new Response("event: message.created\n\n", {
      headers: { "content-type": "text/event-stream", "x-accel-buffering": "no" },
    });
  });
  assert.equal((await login(password, "https://example.test")).status, 403);
  const started = performance.now();
  assert.equal((await login(apiToken)).status, 401);
  assert(performance.now() - started >= 4900, "Incorrect password must wait five seconds");
  assert.equal((await login(settings.KICK_WEB_PASSWORD)).status, 401);
  assert.equal((await login(hash)).status, 401);
  assert.equal((await login("a".repeat(1024))).status, 400);
  assert.equal((await route(["personal"])).status, 401);

  const loggedIn = await login(password);
  assert.equal(loggedIn.status, 200);
  assert.deepEqual(await loggedIn.json(), { authenticated: true });
  const setCookie = loggedIn.headers.get("set-cookie")!;
  assert.match(setCookie, /HttpOnly; SameSite=Strict; Max-Age=43200/);
  assert(!setCookie.includes(password) && !setCookie.includes(apiToken));
  const cookie = setCookie.split(";")[0];
  assert.equal((await route(["personal"], { headers: { cookie: cookie + "a" } })).status, 401);
  assert.equal((await route(["personal", "messages"], { method: "POST", headers: { cookie } })).status, 401);
  assert.equal((await route(["bridge", "poll"], { method: "POST", headers: { cookie, origin } })).status, 401);
  assert.equal((await route(["personal", "..", "bridge"], { headers: { cookie } })).status, 400);
  assert.equal(upstream.mock.callCount(), 0);

  const stream = await route(["personal"], { headers: { cookie, "x-kick-browser-session": "untrusted" } });
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get("x-accel-buffering"), "no");
  assert.equal(stream.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await stream.text(), "event: message.created\n\n");
  assert.equal((await route(["personal"], { headers: {
    authorization: "Bearer " + apiToken, "x-kick-browser-session": "untrusted",
  } })).status, 200);
  assert.equal(upstream.mock.callCount(), 2);
  const browserHeaders = new Headers(upstream.mock.calls[0].arguments[1]?.headers);
  assert.equal(browserHeaders.get("authorization"), "Bearer " + browserToken);
  const browserId = browserHeaders.get("x-kick-browser-session");
  assert.match(browserId!, /^[\da-f-]{36}$/);
  const apiHeaders = new Headers(upstream.mock.calls[1].arguments[1]?.headers);
  assert.equal(apiHeaders.get("authorization"), "Bearer " + apiToken);
  assert.equal(apiHeaders.get("x-kick-browser-session"), null);
  await route(["personal", "direct"], { method: "POST", headers: { cookie, origin } });

  const signedOut = await session.DELETE(new Request(origin + "/api/session", {
    method: "DELETE", headers: { origin, cookie },
  }));
  assert.match(signedOut.headers.get("set-cookie")!, /kick_session=;.*Max-Age=0/);
  const [logoutUrl, logoutInit] = upstream.mock.calls.at(-1)!.arguments;
  assert.equal((logoutUrl as URL).pathname, "/browser-session");
  assert.equal(logoutInit?.method, "DELETE");
  assert.equal(new Headers(logoutInit?.headers).get("x-kick-browser-session"), browserId);
  assert.equal((await route(["personal"], { headers: { cookie } })).status, 401);

  const nextCookie = (await login(password)).headers.get("set-cookie")!.split(";")[0];
  const secondCookie = (await login(password)).headers.get("set-cookie")!.split(";")[0];
  const change = (current: string, replacement: string, cookie = nextCookie, from = origin) =>
    session.PATCH(new Request(origin + "/api/session", {
      method: "PATCH", headers: { origin: from, cookie, "content-type": "application/json" },
      body: JSON.stringify({ current, password: replacement }),
    }));
  const replacement = "replacement-password-for-session-tests";
  assert.equal((await change(password, replacement, "")).status, 401);
  assert.equal((await change(password, replacement, nextCookie, "https://example.test")).status, 403);
  assert.equal((await change(password, " ")).status, 400);
  assert.equal((await change(password, apiToken)).status, 400);
  assert.equal((await change(password, "a".repeat(1024))).status, 400);
  assert.equal((await change(password, replacement)).status, 200);
  assert.equal((await route(["personal"], { headers: { cookie: secondCookie } })).status, 401);
  assert.equal((await route(["personal"], { headers: { cookie: nextCookie } })).status, 401);
  assert.equal((await login(replacement)).status, 200);
  writeFileSync(file, "invalid-hash");
  assert.equal((await login(replacement)).status, 503);
  const rotated = "rotated-web-password-for-local-fixtures";
  writeFileSync(file, await hashPassword(rotated));
  const status = await session.GET(new Request(origin + "/api/session", { headers: { cookie: nextCookie } }));
  assert.deepEqual(await status.json(), { authenticated: false });
  assert.equal((await login(replacement)).status, 401);

  process.env.KICK_WEB_ORIGIN = "https://kick.example.test";
  assert.equal((await login(rotated)).status, 403);
  const secure = await login(rotated, "https://kick.example.test", "https://kick.example.test");
  assert.equal(secure.status, 200);
  assert.match(secure.headers.get("set-cookie")!, /; Secure$/);
});
