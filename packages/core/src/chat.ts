import { randomUUID } from "node:crypto";
import { personalAgentId } from "./database.ts";
import type { Db } from "./database.ts";
import { HttpError } from "./http.ts";
import { addToProject, project } from "./projects.ts";
import type { Reaction } from "./reactions.ts";

export type RunStatus = "queued" | "running" | "waiting" | "completed" | "failed" | "stopped" | "interrupted";
export type Run = {
  id: string;
  conversation_id: string;
  status: RunStatus;
  origin: "manual" | "schedule" | "agent";
  prompt: string;
  skill_id: string | null;
  stop_requested: number;
  browser_session_id: string | null;
};
export type Message = {
  id: string;
  seq: number;
  conversation_id: string;
  run_id: string;
  role: "user" | "assistant";
  kind: "prompt" | "steer" | "message" | "progress" | "question" | "result";
  text: string;
  pending: number;
  skill_id: string | null;
  author_agent_id: string | null;
};
export type SnapshotMessage = Message & {
  created_at: number; seen_at: number | null; user_reaction: Reaction | null; agent_reaction: Reaction | null;
};
export type AgentChat = { id: string; title: string; created_at: number; agent_id: string };
export type IncomingMessage = { id: string; text: string; mode: "steer" | "followup"; skillId?: string };

export function conversation(db: Db, id: string) {
  const chat = db.get<AgentChat>("SELECT * FROM conversations WHERE id = ?", id);
  if (chat) return chat;
  if (db.get("SELECT id FROM legacy_chat_aliases WHERE id = ?", id)) return personalConversation(db);
  throw new HttpError(404, "Conversation not found");
}

export function personalConversation(db: Db) {
  return agentConversation(db, personalAgentId);
}

export function agentConversation(db: Db, agentId: string) {
  const chat = db.get<AgentChat>("SELECT * FROM conversations WHERE agent_id = ?", agentId);
  if (!chat) throw new HttpError(404, "Agent not found");
  return chat;
}

export function createTeamAgent(db: Db, name: string, projectId?: string) {
  return db.transaction(() => {
    const id = randomUUID();
    const chatId = randomUUID();
    const created = db.clock();
    db.run("INSERT INTO agents VALUES (?, ?, 'team', ?)", id, name, created);
    db.run("INSERT INTO conversations VALUES (?, ?, ?, ?)", chatId, name, created, id);
    if (projectId) addToProject(db, projectId, id);
    return { id, name, kind: "team", chat_id: chatId, project_id: projectId ?? null, created_at: created };
  });
}

export function addMessage(
  db: Db, run: Run, role: Message["role"], kind: Message["kind"], text: string,
  id: string = randomUUID(), skillId: string | null = null,
  authorAgentId: string | null = role === "assistant" ? conversation(db, run.conversation_id).agent_id : null,
) {
  db.run(
    `INSERT INTO messages(id, conversation_id, run_id, role, kind, text, pending, skill_id, created_at, author_agent_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, run.conversation_id, run.id, role, kind, text, Number(kind === "steer"), skillId, db.clock(), authorAgentId,
  );
  const item = db.get<Message>("SELECT * FROM messages WHERE id = ?", id)!;
  db.event(run.conversation_id, run.id, "message.created", item);
  return item;
}

export function enqueue(
  db: Db, room: string, text: string, origin: Run["origin"],
  skillId: string | null, messageId: string = randomUUID(), authorAgentId: string | null = null,
  browserSessionId: string | null = null,
) {
  const id = randomUUID();
  db.run(
    `INSERT INTO runs(id, conversation_id, status, origin, prompt, skill_id, created_at, browser_session_id)
     VALUES (?, ?, 'queued', ?, ?, ?, ?, ?)`, id, room, origin, text, skillId, db.clock(), browserSessionId,
  );
  const run = db.get<Run>("SELECT * FROM runs WHERE id = ?", id)!;
  if (origin !== "schedule") addMessage(db, run, "user", "prompt", text, messageId, skillId, authorAgentId);
  db.event(room, run.id, "run.queued", { origin, skillId });
  return run;
}

export function submit(db: Db, roomId: string, input: IncomingMessage, browserSessionId: string | null = null) {
  return db.transaction(() => acceptMessage(db, roomId, input, browserSessionId));
}

export function submitToProject(db: Db, projectId: string, input: IncomingMessage, browserSessionId: string | null = null) {
  return db.transaction(() => {
    const assigned = project(db, projectId);
    const previous = db.get<{ project_id: string; conversation_id: string }>(
      `SELECT p.project_id, m.conversation_id FROM project_requests p JOIN messages m ON m.id = p.message_id
       WHERE p.message_id = ?`, input.id,
    );
    if (previous) {
      if (previous.project_id !== projectId) throw new HttpError(409, "Message ID is already in use");
      const chat = conversation(db, previous.conversation_id);
      return { ...acceptMessage(db, chat.id, input, browserSessionId), agentId: chat.agent_id, chatId: chat.id };
    }
    if (!assigned.orchestrator_agent_id) throw new HttpError(409, "Assign a project orchestrator to receive project requests");
    const chat = agentConversation(db, assigned.orchestrator_agent_id);
    const accepted = acceptMessage(db, chat.id, input, browserSessionId);
    if (accepted.duplicate) throw new HttpError(409, "Message ID is already in use");
    db.run("INSERT INTO project_requests VALUES (?, ?)", input.id, projectId);
    db.event(chat.id, accepted.runId, "project.requested", { projectId, messageId: input.id });
    return { ...accepted, agentId: chat.agent_id, chatId: chat.id };
  });
}

export function activeRun(db: Db, roomId: string) {
  return db.get<Run>(`SELECT * FROM runs WHERE conversation_id = ? AND stop_requested = 0 AND origin <> 'schedule'
    AND status IN ('queued', 'running', 'waiting')
    ORDER BY CASE status WHEN 'queued' THEN 1 ELSE 0 END, created_at, rowid LIMIT 1`, roomId);
}

// The caller wraps admission and any related writes in one transaction.
export function acceptMessage(db: Db, roomId: string, input: IncomingMessage, browserSessionId: string | null) {
  const room = conversation(db, roomId).id;
  const existing = db.get<Message>("SELECT * FROM messages WHERE id = ?", input.id);
  if (existing) {
    if (existing.conversation_id !== room || existing.text !== input.text || existing.role !== "user"
      || existing.skill_id !== (input.skillId ?? null)) {
      throw new HttpError(409, "Message ID is already in use");
    }
    return { runId: existing.run_id, messageId: existing.id, duplicate: true };
  }

  if (input.skillId && !db.get("SELECT id FROM skills WHERE id = ?", input.skillId)) {
    throw new HttpError(404, "Skill not found");
  }
  const active = input.mode === "steer" ? activeRun(db, room) : undefined;
  if (active) {
    if (active.browser_session_id && active.browser_session_id !== browserSessionId) {
      // Disarm Direct in the same transaction that admits guidance from outside the owning session.
      db.run(`UPDATE direct_grants SET revoked_at = ? WHERE conversation_id = ? AND browser_session_id = ?
        AND (run_id = ? OR run_id IS NULL) AND closed_at IS NULL AND revoked_at IS NULL`,
      db.clock(), room, active.browser_session_id, active.id);
    }
    addMessage(db, active, "user", "steer", input.text, input.id, input.skillId ?? null);
    db.event(room, active.id, "steering.waiting", { messageId: input.id });
    return { runId: active.id, messageId: input.id, duplicate: false };
  }
  const run = enqueue(db, room, input.text, "manual", input.skillId ?? null, input.id, null, browserSessionId);
  return { runId: run.id, messageId: input.id, duplicate: false };
}

export function claimRun(db: Db) {
  return db.transaction(() => {
    const run = db.get<Run>(
      `SELECT * FROM runs AS queued WHERE status = 'queued' AND NOT EXISTS (
         SELECT 1 FROM runs AS live WHERE live.conversation_id = queued.conversation_id
           AND (live.origin = 'schedule') = (queued.origin = 'schedule')
           AND live.status IN ('running', 'waiting')
       ) ORDER BY origin = 'schedule', created_at, rowid LIMIT 1`,
    );
    if (!run) return undefined;
    setRunState(db, run, "running");
    return { ...run, status: "running" as const };
  });
}

export function setRunState(db: Db, run: Run, status: RunStatus, error: string | null = null) {
  const finished = ["completed", "failed", "stopped", "interrupted"].includes(status);
  db.run("UPDATE runs SET status = ?, finished_at = ?, error = ? WHERE id = ?",
    status, finished ? db.clock() : null, error, run.id);
  db.event(run.conversation_id, run.id, "run." + status, error ? { error } : {});
}

export function finishSilently(db: Db, run: Run, includeNext = false) {
  db.transaction(() => {
    db.event(run.conversation_id, run.id, "run.silent", { includeNext });
    setRunState(db, run, "completed");
  });
}

// Only the immediately preceding manual turn can suppress a reply. Scheduled
// jobs and peer requests neither consume nor inherit the user's instruction.
export function previousSilence(db: Db, run: Run) {
  if (run.origin !== "manual") return undefined;
  return db.get<{ includeNext: number }>(`SELECT json_extract(data, '$.includeNext') AS includeNext
    FROM events WHERE type = 'run.silent' AND run_id = (
      SELECT id FROM runs WHERE conversation_id = ? AND origin = 'manual'
        AND rowid < (SELECT rowid FROM runs WHERE id = ?) ORDER BY rowid DESC LIMIT 1
    )`, run.conversation_id, run.id);
}

export function requestStop(db: Db, id: string) {
  return db.transaction(() => {
    const run = db.get<Run>("SELECT * FROM runs WHERE id = ?", id);
    if (!run) throw new HttpError(404, "Run not found");
    if (run.status === "queued") {
      setRunState(db, run, "stopped");
    } else if (run.status === "running" || run.status === "waiting") {
      db.run("UPDATE runs SET stop_requested = 1 WHERE id = ?", id);
      db.event(run.conversation_id, run.id, "run.stopping", {});
    }
  });
}

export function recoverRuns(db: Db) {
  db.transaction(() => {
    for (const run of db.all<Run>("SELECT * FROM runs WHERE status IN ('running', 'waiting')")) {
      setRunState(db, run, "interrupted", "Worker restarted. A tool already started may have completed.");
      if (run.origin === "schedule") {
        const task = db.get<{ title: string }>(`UPDATE schedules SET status = 'paused' WHERE status = 'active'
          AND id IN (SELECT schedule_id FROM occurrences WHERE run_id = ?) RETURNING title`, run.id);
        if (task) addMessage(db, run, "assistant", "result",
          task.title + " paused when Kick restarted. An action may have finished. Check progress before resuming.");
      }
    }
  });
}

export function history(db: Db, run: Run) {
  const records = db.all<Message>(
    `SELECT m.* FROM messages m JOIN runs r ON r.id = m.run_id
     WHERE m.conversation_id = ? AND m.pending = 0 AND r.id <> ?
       AND r.status IN ('completed','stopped','failed','interrupted')
     ORDER BY m.seq DESC LIMIT 79`, run.conversation_id, run.id,
  );
  const prompt = db.get<Message>("SELECT * FROM messages WHERE run_id = ? AND kind = 'prompt'", run.id)!;
  const previous: Message[] = [];
  let characters = prompt.text.length;
  for (const record of records) {
    characters += record.text.length;
    if (characters > 60_000) break;
    previous.push(record);
  }
  return [...previous.reverse(), prompt];
}

export function hasGuidance(db: Db, run: Run) {
  return Boolean(db.get("SELECT id FROM messages WHERE run_id = ? AND pending = 1 LIMIT 1", run.id));
}

export function takeGuidance(db: Db, run: Run) {
  return db.transaction(() => {
    const entries = db.all<Message>("SELECT * FROM messages WHERE run_id = ? AND pending = 1 ORDER BY seq", run.id);
    for (const item of entries) {
      db.run("UPDATE messages SET pending = 0 WHERE seq = ?", item.seq);
      db.event(run.conversation_id, run.id, "steering.applied", { messageId: item.id });
    }
    return entries;
  });
}

export function react(db: Db, room: string, seq: number, actor: "user" | "agent", reaction: Reaction | null) {
  db.transaction(() => {
    const message = db.get<Message>("SELECT * FROM messages WHERE seq = ? AND conversation_id = ?", seq, room);
    if (!message) throw new HttpError(404, "Message not found");
    const column = actor === "user" ? "user_reaction" : "agent_reaction";
    db.run(`INSERT INTO message_reactions(message_seq, ${column}, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(message_seq) DO UPDATE SET ${column} = excluded.${column}, updated_at = excluded.updated_at`,
      seq, reaction, db.clock());
    if (!reaction) db.run(`DELETE FROM message_reactions WHERE message_seq = ?
      AND user_reaction IS NULL AND agent_reaction IS NULL`, seq);
    db.event(room, message.run_id, "message.reaction", { seq, actor, reaction });
  });
}

export function deleteMessage(db: Db, room: string, seq: number) {
  db.transaction(() => {
    const message = db.get<Message>("SELECT * FROM messages WHERE seq = ? AND conversation_id = ?", seq, room);
    if (!message) throw new HttpError(404, "Message not found");
    if (db.get("SELECT 1 FROM runs WHERE id = ? AND status IN ('queued','running','waiting')", message.run_id)) {
      throw new HttpError(409, "Stop this turn before deleting its messages.");
    }
    if (db.get("SELECT 1 FROM project_requests WHERE message_id = ?", message.id)) {
      throw new HttpError(409, "This message is linked to a project request.");
    }
    if (message.kind === "prompt") db.run("UPDATE runs SET prompt = '' WHERE id = ?", message.run_id);
    db.run(`DELETE FROM events WHERE run_id = ? AND type = 'message.created' AND json_extract(data, '$.id') = ?`,
      message.run_id, message.id);
    db.run("DELETE FROM messages WHERE seq = ?", seq);
    db.event(room, message.run_id, "message.deleted", { seq });
  });
}

export function snapshot(db: Db, roomId: string) {
  return db.transaction(() => {
    const chat = conversation(db, roomId);
    return {
      conversation: chat,
      cursor: db.get<{ id: number }>("SELECT coalesce(max(id), 0) as id FROM events WHERE conversation_id = ?", chat.id)!.id,
      // Reuse the first pickup event, including for chats from before receipts existed.
      messages: db.all<SnapshotMessage>(`SELECT m.*, mr.user_reaction, mr.agent_reaction, CASE
        WHEN m.role = 'user' AND m.author_agent_id IS NULL THEN (
          SELECT e.created_at FROM events e WHERE e.run_id = m.run_id AND (
            (m.kind = 'prompt' AND e.type = 'run.running') OR
            (m.kind = 'steer' AND e.type = 'steering.applied' AND json_extract(e.data, '$.messageId') = m.id)
          ) ORDER BY e.id LIMIT 1
        ) END AS seen_at FROM messages m LEFT JOIN message_reactions mr ON mr.message_seq = m.seq
        WHERE m.conversation_id = ? ORDER BY m.seq`, chat.id),
      runs: db.all(`SELECT id, conversation_id, status, origin, prompt, skill_id, stop_requested, created_at, finished_at, error
        FROM runs WHERE conversation_id = ? AND (origin <> 'schedule' OR
          (status = 'completed' AND EXISTS (SELECT 1 FROM messages m WHERE m.run_id = runs.id AND m.role = 'assistant')))
        ORDER BY created_at, rowid`, chat.id),
    };
  });
}

export function searchMessages(db: Db, query: string, chatId = personalConversation(db).id) {
  const terms = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 12);
  if (!terms?.length) return [];
  return db.all(
    `SELECT m.id, m.conversation_id, m.run_id, m.role, m.text, m.created_at
     FROM messages_search s JOIN messages m ON m.seq = s.rowid
     WHERE messages_search MATCH ? AND m.conversation_id = ?
     ORDER BY bm25(messages_search), m.seq DESC LIMIT 40`,
    terms.map((term) => '"' + term + '"').join(" AND "), chatId,
  );
}
