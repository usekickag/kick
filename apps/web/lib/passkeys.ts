import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WebAuthnCredential } from "@simplewebauthn/server";
import { cookieValue } from "./session.ts";
import type { activeSession } from "./session.ts";

const challengeCookie = "kick_passkey";
const challengeSeconds = 120;
const challengeLimit = 256;
export const passkeyTimeout = (challengeSeconds - 5) * 1000;

type Ceremony = "register" | "login";
type Challenge = {
  ceremony: Ceremony;
  challenge: string;
  origin: string;
  account: string;
  session?: NonNullable<ReturnType<typeof activeSession>>;
};
const pending = new Map<string, Challenge & { expiresAt: number }>();

function passkeyCookie(secure: boolean, id = "") {
  return `${challengeCookie}=${id}; Path=/api/session/passkey; HttpOnly; SameSite=Strict; Max-Age=${id ? challengeSeconds : 0}${secure ? "; Secure" : ""}`;
}

export function passkeyAccount(configKey: string, rpID: string) {
  return createHmac("sha256", configKey).update("kick passkey user\0").update(rpID).digest();
}

export function beginPasskey(request: Request, secure: boolean, challenge: Challenge) {
  const previous = cookieValue(request, challengeCookie);
  if (previous) pending.delete(previous);
  const now = Date.now();
  for (const [id, entry] of pending) {
    if (entry.expiresAt <= now || entry.session?.abort.signal.aborted) pending.delete(id);
  }
  const oldest = pending.keys().next().value;
  if (pending.size >= challengeLimit && oldest) pending.delete(oldest);
  const id = randomBytes(32).toString("base64url");
  pending.set(id, { ...challenge, expiresAt: now + challengeSeconds * 1000 });
  return passkeyCookie(secure, id);
}

export function takePasskey(request: Request, secure: boolean) {
  const id = cookieValue(request, challengeCookie) ?? "";
  const entry = pending.get(id);
  pending.delete(id);
  return {
    entry: entry && entry.expiresAt > Date.now() ? entry : undefined,
    clear: passkeyCookie(secure),
  };
}

function withPasskeys<T>(action: (db: DatabaseSync) => T) {
  const path = process.env.KICK_WEB_AUTH_DATABASE?.trim() || ".kick/web-auth.db";
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS passkeys (
        account TEXT NOT NULL,
        id TEXT NOT NULL,
        public_key BLOB NOT NULL,
        counter INTEGER NOT NULL,
        PRIMARY KEY (account, id)
      ) STRICT;`);
    return action(db);
  } finally {
    db.close();
  }
}

export function passkeyIds(account: string) {
  return withPasskeys((db) => db.prepare("SELECT id FROM passkeys WHERE account = ?").all(account) as { id: string }[]);
}

export function passkeyCredential(account: string, id: string) {
  return withPasskeys(
    (db) =>
      db
        .prepare("SELECT id, public_key AS publicKey, counter FROM passkeys WHERE account = ? AND id = ?")
        .get(account, id) as WebAuthnCredential | undefined,
  );
}

export function savePasskey(account: string, credential: WebAuthnCredential) {
  return withPasskeys(
    (db) =>
      db
        .prepare("INSERT OR IGNORE INTO passkeys (account, id, public_key, counter) VALUES (?, ?, ?, ?)")
        .run(account, credential.id, credential.publicKey, credential.counter).changes === 1,
  );
}

export function advancePasskey(account: string, credential: WebAuthnCredential, counter: number) {
  return withPasskeys(
    (db) =>
      db
        .prepare("UPDATE passkeys SET counter = ? WHERE account = ? AND id = ? AND counter = ?")
        .run(counter, account, credential.id, credential.counter).changes === 1,
  );
}
