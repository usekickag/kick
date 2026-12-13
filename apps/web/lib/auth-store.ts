import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function withAuthStore<T>(action: (db: DatabaseSync) => T) {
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
      ) STRICT;
      CREATE TABLE IF NOT EXISTS web_password (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        configured TEXT NOT NULL, hash TEXT NOT NULL
      ) STRICT;`);
    return action(db);
  } finally {
    db.close();
  }
}

// A fresh hash from the setup CLI takes precedence over an older in-app change.
function fingerprint(configured: string) {
  return createHash("sha256").update(configured).digest("hex");
}

export function effectiveHash(configured: string) {
  return withAuthStore(db => {
    const row = db.prepare("SELECT hash FROM web_password WHERE slot = 1 AND configured = ?")
      .get(fingerprint(configured)) as { hash: string } | undefined;
    return row?.hash ?? configured;
  });
}

export function changeHash(configured: string, hash: string) {
  withAuthStore(db => db.prepare(`INSERT INTO web_password VALUES (1, ?, ?)
    ON CONFLICT(slot) DO UPDATE SET configured = excluded.configured, hash = excluded.hash`)
    .run(fingerprint(configured), hash));
}
