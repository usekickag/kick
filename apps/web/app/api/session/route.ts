import { setTimeout as sleep } from "node:timers/promises";
import {
  activeSession,
  browserConfig,
  credentials,
  endSession,
  readPassword,
  sessionCookie,
  sessionJson as json,
  startSession,
} from "../../../lib/session.ts";
import { passwordMatches } from "../../../lib/password.mts";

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
    return json({ authenticated: true }, 200, sessionCookie(config, startSession(request, auth.configKey)));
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
