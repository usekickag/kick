import { randomUUID } from "node:crypto";
import { personalAgentId } from "./database.ts";
import type { Db } from "./database.ts";
import { HttpError } from "./http.ts";

export type Skill = { id: string; name: string; markdown: string; revision: number };
type Memory = { id: string; text: string; updated_at: number; agent_id: string };

export function getSkill(db: Db, id: string) {
  const item = db.get<Skill>("SELECT * FROM skills WHERE id = ?", id);
  if (!item) throw new HttpError(404, "Skill not found");
  return item;
}

export function saveSkill(db: Db, fields: { name: string; markdown: string }, id: string = randomUUID()) {
  db.run(
    `INSERT INTO skills VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, markdown = excluded.markdown, revision = skills.revision + 1,
      updated_at = excluded.updated_at`,
    id,
    fields.name,
    fields.markdown,
    db.clock(),
    db.clock(),
  );
  return getSkill(db, id);
}

export function saveMemory(db: Db, text: string, options: { id?: string; source?: string; agentId?: string } = {}) {
  const { id = randomUUID(), source = null, agentId = personalAgentId } = options;
  db.run(
    `INSERT INTO memory(id, text, source_message_id, created_at, updated_at, agent_id)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE
     SET text = excluded.text, updated_at = excluded.updated_at WHERE memory.agent_id = excluded.agent_id`,
    id,
    text,
    source,
    db.clock(),
    db.clock(),
    agentId,
  );
  const entry = db.get<Memory>("SELECT * FROM memory WHERE id = ? AND agent_id = ?", id, agentId);
  if (!entry) throw new HttpError(404, "Memory not found");
  return entry;
}

export function explicitMemory(db: Db, messageId: string, instruction: string, agentId = personalAgentId) {
  const match = /^(?:please\s+)?remember(?:\s+that)?[:\s]+([\s\S]+)$/i.exec(instruction.trim());
  if (!match) return;
  const text = match[1].trim();
  if (!text || text.length > 2000) return;
  const old = db.get("SELECT id FROM memory WHERE source_message_id = ?", messageId);
  if (!old) return saveMemory(db, text, { id: "memory:" + messageId, source: messageId, agentId });
}

export function memoryContext(db: Db, agentId = personalAgentId) {
  return db.all<Memory>("SELECT * FROM memory WHERE agent_id = ? ORDER BY updated_at DESC LIMIT 30", agentId);
}
