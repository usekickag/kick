import { setTimeout as sleep } from "node:timers/promises";
import {
  activeSession, browserConfig, credentials, endAllSessions, endSession, readPassword, readSessionJson,
  sessionCookie, sessionJson as json, startSession,
} from "../../../lib/session.ts";
import { hashPassword, maxPasswordRequestBytes, passwordMatches } from "../../../lib/password.mts";
import { changeHash } from "../../../lib/auth-store.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

let pendingVerifications = 0;

export async function GET(request: Request) {
  if (!browserConfig(request)) return json({ error: "Origin is not allowed" }, 403);
  const auth = credentials();
  if (!auth) return json({ error: "Browser sign-in is unavailable. Check Kick's server configuration." }, 503);
  return json({ authenticated: Boolean(activeSession(request, auth.configKey)) });
}

export async function POST(request: Request) {
  const config = browserConfig(request);
  if (!config) return json({ error: "Origin is not allowed" }, 403);
  const auth = credentials();
  if (!auth) return json({ error: "Browser sign-in is unavailable. Check Kick's server configuration." }, 503);
  const password = await readPassword(request);
  if (password === undefined) return json({ error: "Send a password in a JSON body up to 1 KiB" }, 400);
  if (pendingVerifications >= 2) return json({ error: "Sign-in is busy. Try again shortly." }, 429);
  pendingVerifications++;
  try {
    if (!(await passwordMatches(auth.passwordHash, password)) || password === auth.apiToken) {
      await sleep(5000);
      return json({ error: "Incorrect password" }, 401);
    }
    if (credentials()?.configKey !== auth.configKey) return json({ error: "Sign in again." }, 401);
    return json({ authenticated: true }, 200, sessionCookie(config, startSession(request, auth.configKey)));
  } finally {
    pendingVerifications--;
  }
}

export async function PATCH(request: Request) {
  const config = browserConfig(request);
  if (!config) return json({ error: "Origin is not allowed" }, 403);
  const auth = credentials();
  const session = auth && activeSession(request, auth.configKey);
  if (!auth || !session) return json({ error: "Sign in again." }, 401);
  const body = await readSessionJson(request, maxPasswordRequestBytes * 3) as
    { current?: unknown; password?: unknown } | undefined;
  const password = body?.password;
  if (typeof body?.current !== "string" || typeof password !== "string" || !password.trim()
    || password === body.current || password === auth.apiToken
    || Buffer.byteLength(JSON.stringify({ password })) > maxPasswordRequestBytes) {
    return json({ error: "Choose a different, nonblank password within the sign-in length limit." }, 400);
  }
  if (pendingVerifications >= 2) return json({ error: "Sign-in is busy. Try again shortly." }, 429);
  pendingVerifications++;
  try {
    if (!await passwordMatches(auth.passwordHash, body.current)) {
      await sleep(5000);
      return json({ error: "Incorrect current password." }, 403);
    }
    const hash = await hashPassword(password);
    if (credentials()?.configKey !== auth.configKey || activeSession(request, auth.configKey) !== session) {
      return json({ error: "Sign in again." }, 401);
    }
    changeHash(auth.configured, hash);
    await endAllSessions();
    return json({ authenticated: false }, 200, sessionCookie(config));
  } finally {
    pendingVerifications--;
  }
}

export async function DELETE(request: Request) {
  const config = browserConfig(request);
  if (!config) return json({ error: "Origin is not allowed" }, 403);
  await endSession(request);
  return json({ authenticated: false }, 200, sessionCookie(config));
}
