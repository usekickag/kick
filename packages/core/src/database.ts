import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";

const schema = `
CREATE TABLE IF NOT EXISTS provider_keys (
  preset TEXT PRIMARY KEY, encrypted TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS personal_profile (
  field TEXT PRIMARY KEY, value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS model_selection (
  slot INTEGER PRIMARY KEY CHECK (slot = 1), source TEXT NOT NULL, name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('personal', 'team')),
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS agents_one_personal ON agents(kind) WHERE kind = 'personal';
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL,
  orchestrator_agent_id TEXT REFERENCES agents(id)
);
CREATE TABLE IF NOT EXISTS project_agents (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  project_id TEXT NOT NULL REFERENCES projects(id)
);
CREATE INDEX IF NOT EXISTS project_agents_project ON project_agents(project_id);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id)
);
CREATE TABLE IF NOT EXISTS legacy_chat_aliases (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
  status TEXT NOT NULL, origin TEXT NOT NULL, prompt TEXT NOT NULL, skill_id TEXT,
  stop_requested INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  finished_at INTEGER, error TEXT, browser_session_id TEXT
);
CREATE INDEX IF NOT EXISTS runs_queue ON runs(status, created_at);
CREATE INDEX IF NOT EXISTS runs_conversation ON runs(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS agent_exchanges (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  sender_agent_id TEXT NOT NULL REFERENCES agents(id), recipient_agent_id TEXT NOT NULL REFERENCES agents(id),
  sender_run_id TEXT NOT NULL REFERENCES runs(id), recipient_run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
  question TEXT NOT NULL, status TEXT NOT NULL, answer TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_exchanges_pending ON agent_exchanges(status, sender_agent_id);
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id), run_id TEXT REFERENCES runs(id),
  role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL,
  pending INTEGER NOT NULL DEFAULT 0, skill_id TEXT, author_agent_id TEXT REFERENCES agents(id)
);
CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS messages_run ON messages(run_id);
CREATE TABLE IF NOT EXISTS project_requests (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  project_id TEXT NOT NULL REFERENCES projects(id)
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_search USING fts5(text, content='messages', content_rowid='seq');
CREATE TRIGGER IF NOT EXISTS messages_search_insert AFTER INSERT ON messages BEGIN
  INSERT INTO messages_search(rowid, text) VALUES (new.seq, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_search_delete AFTER DELETE ON messages BEGIN
  INSERT INTO messages_search(messages_search, rowid, text) VALUES ('delete', old.seq, old.text);
END;
CREATE TABLE IF NOT EXISTS message_reactions (
  message_seq INTEGER PRIMARY KEY REFERENCES messages(seq) ON DELETE CASCADE,
  user_reaction TEXT, agent_reaction TEXT, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL REFERENCES conversations(id),
  run_id TEXT, type TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_conversation ON events(conversation_id, id);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id, id);
CREATE TABLE IF NOT EXISTS memory (
  id TEXT PRIMARY KEY, text TEXT NOT NULL, source_message_id TEXT UNIQUE,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id)
);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, markdown TEXT NOT NULL,
  revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
  title TEXT NOT NULL, prompt TEXT NOT NULL, skill_id TEXT,
  cadence TEXT NOT NULL, zone TEXT NOT NULL, hour INTEGER NOT NULL, minute INTEGER NOT NULL,
  next_at INTEGER, status TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(status, next_at);
CREATE TABLE IF NOT EXISTS occurrences (
  schedule_id TEXT NOT NULL REFERENCES schedules(id), due_at INTEGER NOT NULL,
  run_id TEXT REFERENCES runs(id), status TEXT NOT NULL,
  PRIMARY KEY (schedule_id, due_at)
);
CREATE INDEX IF NOT EXISTS occurrences_run ON occurrences(run_id);
CREATE TABLE IF NOT EXISTS bridge (
  slot INTEGER PRIMARY KEY CHECK (slot = 1), session TEXT NOT NULL, platform TEXT NOT NULL,
  shell TEXT NOT NULL, cwd TEXT NOT NULL, seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS direct_grants (
  id TEXT PRIMARY KEY, session TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id), run_id TEXT REFERENCES runs(id),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, closed_at INTEGER,
  browser_session_id TEXT, browser_valid_until INTEGER
);
CREATE TABLE IF NOT EXISTS direct_commands (
  id TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES direct_grants(id),
  run_id TEXT NOT NULL REFERENCES runs(id), script TEXT NOT NULL, cwd TEXT,
  status TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL, claimed_at INTEGER
);
CREATE INDEX IF NOT EXISTS direct_commands_queue ON direct_commands(grant_id, status, created_at);
CREATE TABLE IF NOT EXISTS telegram_run_routes (
  bot TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
  chat INTEGER NOT NULL, thread INTEGER NOT NULL,
  cursor INTEGER NOT NULL, delivered_parts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bot, run_id)
);
CREATE TABLE IF NOT EXISTS telegram_direct_steers (
  bot TEXT NOT NULL, id TEXT NOT NULL, source_id TEXT NOT NULL, prompt_id INTEGER,
  run_id TEXT NOT NULL REFERENCES runs(id), grant_id TEXT NOT NULL REFERENCES direct_grants(id),
  chat INTEGER NOT NULL, thread INTEGER NOT NULL, text TEXT, status TEXT NOT NULL DEFAULT 'pending',
  PRIMARY KEY (bot, id), UNIQUE (bot, source_id)
);
CREATE TABLE IF NOT EXISTS telegram_inline (
  bot TEXT NOT NULL, message_id TEXT NOT NULL, mode TEXT NOT NULL, query TEXT NOT NULL,
  status TEXT NOT NULL, answer TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY (bot, message_id)
);
CREATE INDEX IF NOT EXISTS telegram_inline_queue ON telegram_inline(bot, status, created_at);
`;

export const personalAgentId = "kick";

function migrateAgentChats(raw: DatabaseSync, now: number) {
  if (!raw.prepare("PRAGMA table_info(projects)").all().some((column) => column.name === "orchestrator_agent_id")) {
    raw.exec("ALTER TABLE projects ADD COLUMN orchestrator_agent_id TEXT REFERENCES agents(id)");
  }
  raw.exec(`CREATE TRIGGER IF NOT EXISTS projects_orchestrator_member
    BEFORE UPDATE OF orchestrator_agent_id ON projects
    WHEN NEW.orchestrator_agent_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM project_agents WHERE project_id = NEW.id AND agent_id = NEW.orchestrator_agent_id
    ) BEGIN SELECT RAISE(ABORT, 'The orchestrator must be a project member'); END;`);
  for (const table of ["conversations", "memory"]) {
    if (!raw.prepare("PRAGMA table_info(" + table + ")").all().some((column) => column.name === "agent_id")) {
      raw.exec("ALTER TABLE " + table + " ADD COLUMN agent_id TEXT REFERENCES agents(id)");
    }
  }
  if (!raw.prepare("PRAGMA table_info(messages)").all().some((column) => column.name === "author_agent_id")) {
    raw.exec("ALTER TABLE messages ADD COLUMN author_agent_id TEXT REFERENCES agents(id)");
  }
  raw.prepare("INSERT OR IGNORE INTO agents VALUES (?, 'Kick', 'personal', ?)").run(personalAgentId, now);
  raw.prepare("UPDATE memory SET agent_id = ? WHERE agent_id IS NULL").run(personalAgentId);

  const legacyTelegram = raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'telegram_rooms'").get();
  if (legacyTelegram) {
    // Adopt the outstanding delivery cursor before Telegram conversations are merged.
    raw.exec(`INSERT OR IGNORE INTO telegram_run_routes(bot, run_id, chat, thread, cursor, delivered_parts)
      SELECT t.bot, r.id, t.chat, t.thread, t.cursor,
        CASE WHEN r.id = (
          SELECT e.run_id FROM events e WHERE e.conversation_id = t.conversation_id AND e.id > t.cursor
            AND ((e.type = 'message.created' AND json_extract(e.data, '$.role') = 'assistant')
              OR e.type IN ('run.stopped', 'run.failed', 'run.interrupted'))
          ORDER BY e.id LIMIT 1
        ) THEN t.delivered_parts ELSE 0 END
      FROM telegram_rooms t JOIN runs r ON r.conversation_id = t.conversation_id
      WHERE r.status IN ('queued', 'running', 'waiting')
        OR EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id AND e.id > t.cursor);
      DROP TABLE telegram_rooms;`);
  }

  const singleton = raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'personal_chat'").get();
  const prior = singleton && raw.prepare("SELECT conversation_id AS id FROM personal_chat WHERE slot = 1").get();
  const existing = raw.prepare("SELECT id FROM conversations WHERE agent_id = ?").get(personalAgentId)
    ?? prior
    ?? raw.prepare(`SELECT c.id FROM conversations c WHERE c.agent_id IS NULL
      ORDER BY EXISTS (SELECT 1 FROM schedules s WHERE s.conversation_id = c.id),
        NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id),
        c.created_at, c.rowid LIMIT 1`).get();
  const id = typeof existing?.id === "string" ? existing.id : randomUUID();
  raw.exec("DROP TRIGGER IF EXISTS conversations_single;");
  if (singleton) raw.exec("DROP TABLE personal_chat;");
  if (!existing) raw.prepare("INSERT INTO conversations VALUES (?, 'Kick', ?, ?)").run(id, now, personalAgentId);
  else raw.prepare("UPDATE conversations SET agent_id = ? WHERE id = ?").run(personalAgentId, id);
  if (raw.prepare("SELECT id FROM conversations WHERE agent_id IS NULL LIMIT 1").get()) {
    const legacy = "(SELECT id FROM conversations WHERE agent_id IS NULL)";
    raw.exec("INSERT OR IGNORE INTO legacy_chat_aliases SELECT id, title, created_at FROM conversations WHERE agent_id IS NULL");
    raw.prepare(`UPDATE events SET data = json_set(data, '$.conversation_id', ?)
      WHERE conversation_id IN ${legacy} AND type = 'message.created'`).run(id);
    // Host access granted to a previous chat must be issued again for the shared transcript.
    raw.prepare(`UPDATE direct_grants SET revoked_at = coalesce(revoked_at, ?)
      WHERE conversation_id IN ${legacy} AND closed_at IS NULL`).run(now);
    for (const table of ["runs", "messages", "events", "schedules", "direct_grants"]) {
      raw.prepare("UPDATE " + table + " SET conversation_id = ? WHERE conversation_id IN " + legacy).run(id);
    }
    raw.exec("DELETE FROM conversations WHERE agent_id IS NULL");
  }
  raw.exec(`CREATE UNIQUE INDEX IF NOT EXISTS conversations_one_per_agent ON conversations(agent_id);
    CREATE INDEX IF NOT EXISTS memory_agent ON memory(agent_id, updated_at);
    CREATE TRIGGER IF NOT EXISTS conversations_require_agent BEFORE INSERT ON conversations
    WHEN NEW.agent_id IS NULL BEGIN SELECT RAISE(ABORT, 'A chat requires an agent'); END;
    CREATE TRIGGER IF NOT EXISTS conversations_keep_agent BEFORE UPDATE OF agent_id ON conversations
    WHEN OLD.agent_id IS NOT NULL AND NEW.agent_id IS NOT OLD.agent_id
    BEGIN SELECT RAISE(ABORT, 'A chat belongs to one agent'); END;
    CREATE TRIGGER IF NOT EXISTS memory_require_agent BEFORE INSERT ON memory
    WHEN NEW.agent_id IS NULL BEGIN SELECT RAISE(ABORT, 'Memory requires an agent'); END;
    CREATE TRIGGER IF NOT EXISTS memory_keep_agent BEFORE UPDATE OF agent_id ON memory
    WHEN OLD.agent_id IS NOT NULL AND NEW.agent_id IS NOT OLD.agent_id
    BEGIN SELECT RAISE(ABORT, 'Memory belongs to one agent'); END;`);
}

export class Db {
  readonly raw: DatabaseSync;
  readonly clock: () => number;

  constructor(path: string, clock = Date.now) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.raw = new DatabaseSync(path);
    this.clock = clock;
    this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.raw.exec(schema);
    if (!this.raw.prepare("PRAGMA table_info(schedules)").all().some(column => column.name === "mode")) {
      this.transaction(() => this.raw.exec(`
        ALTER TABLE schedules ADD COLUMN mode TEXT NOT NULL DEFAULT 'report';
        ALTER TABLE schedules ADD COLUMN interval_minutes INTEGER;
        ALTER TABLE schedules ADD COLUMN max_runs INTEGER;
        ALTER TABLE schedules ADD COLUMN end_at INTEGER;
        ALTER TABLE schedules ADD COLUMN notify TEXT NOT NULL DEFAULT 'always';
        ALTER TABLE schedules ADD COLUMN checkpoint TEXT;
        ALTER TABLE schedules ADD COLUMN last_key TEXT;
        ALTER TABLE schedules ADD COLUMN source_run_id TEXT REFERENCES runs(id);
        ALTER TABLE schedules ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
      `));
    }
    if (!this.raw.prepare("PRAGMA table_info(schedules)").all().some(column => column.name === "heartbeat_virtual")) {
      this.raw.exec("ALTER TABLE schedules ADD COLUMN heartbeat_virtual INTEGER NOT NULL DEFAULT 0 CHECK (heartbeat_virtual IN (0,1))");
    }
    if (!this.raw.prepare("PRAGMA table_info(model_selection)").all().some((column) => column.name === "provider_id")) {
      this.raw.exec("ALTER TABLE model_selection ADD COLUMN provider_id TEXT NOT NULL DEFAULT 'default'");
    }
    if (!this.raw.prepare("PRAGMA table_info(model_selection)").all().some((column) => column.name === "effort")) {
      this.raw.exec("ALTER TABLE model_selection ADD COLUMN effort TEXT");
    }
    if (!this.raw.prepare("PRAGMA table_info(runs)").all().some((column) => column.name === "browser_session_id")) {
      this.raw.exec("ALTER TABLE runs ADD COLUMN browser_session_id TEXT");
    }
    if (!this.raw.prepare("PRAGMA table_info(direct_grants)").all().some((column) => column.name === "browser_session_id")) {
      this.raw.exec(`BEGIN;
        ALTER TABLE direct_grants ADD COLUMN browser_session_id TEXT;
        ALTER TABLE direct_grants ADD COLUMN browser_valid_until INTEGER;
        COMMIT;`);
    }
    this.transaction(() => migrateAgentChats(this.raw, this.clock()));
  }

  get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.raw.prepare(sql).get(...args) as T | undefined;
  }

  all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.raw.prepare(sql).all(...args) as T[];
  }

  run(sql: string, ...args: SQLInputValue[]) {
    return this.raw.prepare(sql).run(...args);
  }

  transaction<T>(callback: () => T): T {
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      this.raw.exec("COMMIT");
      return result;
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }

  event(conversation: string, run: string | null, type: string, data: unknown) {
    this.run(
      "INSERT INTO events(conversation_id, run_id, type, data, created_at) VALUES (?, ?, ?, ?, ?)",
      conversation, run, type, JSON.stringify(data), this.clock(),
    );
  }
}
