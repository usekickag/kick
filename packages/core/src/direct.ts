import { randomUUID } from "node:crypto";
import type { Run } from "./chat.ts";
import { conversation } from "./chat.ts";
import type { Db } from "./database.ts";
import { HttpError } from "./http.ts";

type Bridge = { session: string; platform: string; shell: string; cwd: string; seen_at: number };
export type BrowserSession = { id: string; expiresAt: number };
type Grant = {
  id: string;
  session: string;
  conversation_id: string;
  run_id: string | null;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  closed_at: number | null;
  browser_session_id: string | null;
  browser_valid_until: number | null;
};
type Command = {
  id: string;
  grant_id: string;
  run_id: string;
  script: string;
  cwd: string | null;
  status: "queued" | "claimed" | "running" | "completed" | "rejected" | "unknown";
  result: string | null;
};
type HostResult = { stdout: string; stderr: string; exitCode: number | null; error?: string };
const bridgeFreshness = 8_000;
const browserFreshness = 20_000;

function bridge(db: Db, session?: string) {
  const item = db.get<Bridge>("SELECT session, platform, shell, cwd, seen_at FROM bridge WHERE slot = 1");
  if (session && item?.session !== session) throw new HttpError(409, "Bridge session has changed");
  return item;
}

export function bridgeOnline(db: Db) {
  const host = bridge(db);
  return Boolean(host && db.clock() - host.seen_at <= bridgeFreshness);
}

function commandEvent(db: Db, item: Command, type: string, data: object) {
  const run = db.get<Run>("SELECT * FROM runs WHERE id = ?", item.run_id)!;
  db.event(run.conversation_id, run.id, type, { commandId: item.id, ...data });
}

function closeGrants(db: Db) {
  const now = db.clock();
  const ended = db.all<Grant>(
    `SELECT * FROM direct_grants WHERE closed_at IS NULL
     AND (expires_at <= ? OR revoked_at IS NOT NULL OR browser_valid_until IS NULL OR browser_valid_until <= ?)`,
    now,
    now,
  );
  for (const grant of ended) {
    db.run("UPDATE direct_grants SET closed_at = ? WHERE id = ?", now, grant.id);
    const queued = db.all<Command>("SELECT * FROM direct_commands WHERE grant_id = ? AND status = 'queued'", grant.id);
    for (const item of queued) {
      db.run(
        "UPDATE direct_commands SET status = 'rejected', result = ? WHERE id = ?",
        JSON.stringify({ error: "Direct grant ended before launch" }),
        item.id,
      );
      commandEvent(db, item, "direct.command_rejected", { reason: "grant ended" });
    }
    db.event(grant.conversation_id, grant.run_id, "direct.ended", {
      grantId: grant.id,
      reason: grant.revoked_at !== null ? "revoked" : "expired",
    });
  }
}

export function tickDirect(db: Db) {
  db.transaction(() => {
    closeGrants(db);
    const now = db.clock();
    const host = bridge(db);
    const stale = db.all<Command>(
      `SELECT * FROM direct_commands
      WHERE (status = 'claimed' AND claimed_at < ?) OR (status = 'running' AND ? = 1)`,
      now - 20_000,
      Number(!host || now - host.seen_at > 20_000),
    );
    for (const item of stale) {
      db.run(
        "UPDATE direct_commands SET status = 'unknown', result = ? WHERE id = ?",
        JSON.stringify({ error: "The bridge did not confirm the command outcome." }),
        item.id,
      );
      commandEvent(db, item, "direct.command_unknown", {});
    }
  });
}

export function hello(db: Db, info: Omit<Bridge, "seen_at">) {
  db.transaction(() => {
    const previous = bridge(db);
    const now = db.clock();
    if (previous && previous.session !== info.session) {
      db.run("UPDATE direct_grants SET revoked_at = ? WHERE session = ? AND closed_at IS NULL", now, previous.session);
      const unfinished = db.all<Command>(
        `SELECT c.* FROM direct_commands c JOIN direct_grants g ON g.id = c.grant_id
        WHERE g.session = ? AND c.status IN ('claimed', 'running')`,
        previous.session,
      );
      for (const item of unfinished) {
        db.run(
          "UPDATE direct_commands SET status = 'unknown', result = ? WHERE id = ?",
          JSON.stringify({ error: "Bridge restarted. Command outcome is unknown." }),
          item.id,
        );
        commandEvent(db, item, "direct.command_unknown", {});
      }
      closeGrants(db);
    }
    db.run(
      "INSERT OR REPLACE INTO bridge VALUES (1, ?, ?, ?, ?, ?)",
      info.session,
      info.platform,
      info.shell,
      info.cwd,
      now,
    );
  });
}

export function newGrant(db: Db, roomId: string, minutes: number, browser: BrowserSession) {
  return db.transaction(() => {
    const room = conversation(db, roomId).id;
    const host = bridge(db);
    const now = db.clock();
    if (browser.expiresAt <= now) throw new HttpError(403, "This browser session expired");
    if (!host || now - host.seen_at > bridgeFreshness) throw new HttpError(409, "The Direct bridge is offline");
    closeGrants(db);
    const other = db.get<Grant>("SELECT * FROM direct_grants WHERE session = ? AND closed_at IS NULL", host.session);
    if (other && other.browser_session_id !== browser.id)
      throw new HttpError(409, "Direct is in use in another browser session");
    db.run("UPDATE direct_grants SET revoked_at = ? WHERE session = ? AND closed_at IS NULL", now, host.session);
    closeGrants(db);
    const active = db.get<Run>(
      `SELECT * FROM runs WHERE conversation_id = ? AND origin = 'manual'
      AND browser_session_id = ? AND stop_requested = 0 AND status IN ('running','waiting','queued')
      ORDER BY CASE status WHEN 'queued' THEN 1 ELSE 0 END, created_at, rowid LIMIT 1`,
      room,
      browser.id,
    );
    const details = {
      id: randomUUID(),
      session: host.session,
      conversation_id: room,
      run_id: active?.id ?? null,
      created_at: now,
      expires_at: Math.min(now + Math.round(minutes * 60_000), browser.expiresAt),
    };
    db.run(
      `INSERT INTO direct_grants(id, session, conversation_id, run_id, created_at, expires_at, browser_session_id, browser_valid_until)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      details.id,
      details.session,
      room,
      details.run_id,
      details.created_at,
      details.expires_at,
      browser.id,
      Math.min(browser.expiresAt, now + browserFreshness),
    );
    db.event(room, details.run_id, "direct.granted", { grantId: details.id, expiresAt: details.expires_at });
    return details;
  });
}

export function revokeGrant(db: Db, id: string, browser: BrowserSession) {
  db.transaction(() => {
    const grant = db.get<Grant>("SELECT * FROM direct_grants WHERE id = ?", id);
    if (!grant || grant.browser_session_id !== browser.id) throw new HttpError(404, "Direct grant not found");
    if (grant.closed_at === null) {
      db.run("UPDATE direct_grants SET revoked_at = ? WHERE id = ?", db.clock(), id);
      closeGrants(db);
    }
  });
}

export function closeBrowserDirect(db: Db, browser: BrowserSession) {
  db.transaction(() => {
    db.run(
      "UPDATE direct_grants SET revoked_at = ? WHERE browser_session_id = ? AND closed_at IS NULL",
      db.clock(),
      browser.id,
    );
    closeGrants(db);
  });
}

export function renewBrowserDirect(db: Db, browser: BrowserSession) {
  const now = db.clock();
  return (
    db.run(
      `UPDATE direct_grants SET browser_valid_until = ? WHERE browser_session_id = ?
    AND closed_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND browser_valid_until > ?`,
      Math.min(browser.expiresAt, now + browserFreshness),
      browser.id,
      now,
      now,
    ).changes > 0
  );
}

export function availableGrant(db: Db, run: Run, { requireOnline = true } = {}) {
  if (run.origin !== "manual" || !run.browser_session_id) return undefined;
  const host = bridge(db);
  const now = db.clock();
  if (!host || (requireOnline && now - host.seen_at > bridgeFreshness)) return undefined;
  return db.get<Grant>(
    `SELECT * FROM direct_grants WHERE session = ? AND conversation_id = ?
    AND browser_session_id = ? AND closed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
    AND browser_valid_until > ? AND (run_id = ? OR run_id IS NULL)
    ORDER BY created_at DESC LIMIT 1`,
    host.session,
    run.conversation_id,
    run.browser_session_id,
    now,
    now,
    run.id,
  );
}

export function directStatus(db: Db, roomId: string, browser?: BrowserSession) {
  const room = conversation(db, roomId).id;
  const host = bridge(db);
  const now = db.clock();
  const grant = db.get<Grant>(
    `SELECT * FROM direct_grants WHERE conversation_id = ? AND browser_session_id = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    room,
    browser?.id ?? null,
  );
  const finishing = db.all<{ id: string; run_id: string; status: string }>(
    `SELECT c.id, c.run_id, c.status FROM direct_commands c JOIN direct_grants g ON g.id = c.grant_id
     WHERE g.conversation_id = ? AND g.browser_session_id = ? AND c.status IN ('running','claimed')`,
    room,
    browser?.id ?? null,
  );
  return {
    online: Boolean(host && now - host.seen_at <= bridgeFreshness),
    host: host && browser ? { platform: host.platform, shell: host.shell, cwd: host.cwd } : null,
    grant: grant
      ? {
          id: grant.id,
          runId: grant.run_id,
          expiresAt: grant.expires_at,
          minutes: (grant.expires_at - grant.created_at) / 60_000,
          active:
            grant.closed_at === null &&
            grant.revoked_at === null &&
            grant.expires_at > now &&
            (grant.browser_valid_until ?? 0) > now,
        }
      : null,
    finishing,
  };
}

export function queueHostCommand(db: Db, run: Run, id: string, script: string, cwd: string | null) {
  return db.transaction(() => {
    const old = db.get<Command>("SELECT * FROM direct_commands WHERE id = ?", id);
    if (old) {
      if (old.run_id !== run.id || old.script !== script || old.cwd !== cwd) {
        throw new HttpError(409, "Direct command ID is already in use");
      }
      return old;
    }
    const grant = availableGrant(db, run);
    if (!grant) throw new HttpError(409, "A fresh Direct grant is required");
    const current = db.get<Run>("SELECT * FROM runs WHERE id = ?", run.id);
    if (current?.status !== "running" || current.stop_requested) throw new HttpError(409, "Run is not active");
    db.run("UPDATE direct_grants SET run_id = ? WHERE id = ? AND run_id IS NULL", run.id, grant.id);
    db.run(
      "INSERT INTO direct_commands VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, NULL)",
      id,
      grant.id,
      run.id,
      script,
      cwd,
      db.clock(),
    );
    const item = db.get<Command>("SELECT * FROM direct_commands WHERE id = ?", id)!;
    commandEvent(db, item, "direct.command_queued", {});
    return item;
  });
}

export function claimCommand(db: Db, session: string, ready: boolean) {
  return db.transaction(() => {
    bridge(db, session);
    const now = db.clock();
    db.run("UPDATE bridge SET seen_at = ? WHERE slot = 1", now);
    closeGrants(db);
    const active = db.get<Grant>(
      `SELECT * FROM direct_grants WHERE session = ?
      AND closed_at IS NULL AND expires_at > ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      session,
      now,
    );
    if (!active) return { lease: null, command: null };
    const lease = { id: active.id, remainingMs: active.expires_at - now };
    const next = ready
      ? db.get<Command>(
          `SELECT c.* FROM direct_commands c JOIN runs r ON r.id = c.run_id
       WHERE c.status = 'queued' AND c.grant_id = ? AND r.status = 'running' AND r.stop_requested = 0
       ORDER BY c.created_at, c.rowid LIMIT 1`,
          active.id,
        )
      : undefined;
    if (!next) return { lease, command: null };
    db.run("UPDATE direct_commands SET status = 'claimed', claimed_at = ? WHERE id = ?", now, next.id);
    return { lease, command: { id: next.id, script: next.script, cwd: next.cwd, grantId: active.id } };
  });
}

export function reportCommand(
  db: Db,
  session: string,
  id: string,
  status: "running" | "completed" | "rejected",
  result?: HostResult,
) {
  db.transaction(() => {
    bridge(db, session);
    const item = db.get<Command>(
      `SELECT c.* FROM direct_commands c JOIN direct_grants g ON g.id = c.grant_id
      WHERE c.id = ? AND g.session = ?`,
      id,
      session,
    );
    if (!item) throw new HttpError(404, "Command not found");
    if (["completed", "rejected"].includes(item.status)) return;
    if (!["claimed", "running", "unknown"].includes(item.status))
      throw new HttpError(409, "Command has not been claimed");
    if (item.status === "running" && status === "running") return;
    db.run(
      "UPDATE direct_commands SET status = ?, result = ? WHERE id = ?",
      status,
      result ? JSON.stringify(result) : null,
      id,
    );
    commandEvent(
      db,
      item,
      "direct.command_" + status,
      result ? { exitCode: result.exitCode, error: result.error } : {},
    );
  });
}

export function getCommandResult(db: Db, id: string, browser?: BrowserSession) {
  const command = db.get<Pick<Command, "id" | "run_id" | "status" | "result">>(
    `SELECT c.id, c.run_id, c.status, c.result FROM direct_commands c JOIN direct_grants g ON g.id = c.grant_id
     WHERE c.id = ? AND (? IS NULL OR g.browser_session_id = ?)`,
    id,
    browser?.id ?? null,
    browser?.id ?? null,
  );
  if (!command) throw new HttpError(404, "Command not found");
  return { ...command, result: command.result ? (JSON.parse(command.result) as unknown) : null };
}
