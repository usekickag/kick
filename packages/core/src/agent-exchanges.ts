import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { agentConversation, conversation, enqueue, hasGuidance, setRunState } from "./chat.ts";
import type { Run } from "./chat.ts";
import type { Db } from "./database.ts";
import { HttpError } from "./http.ts";
import { orchestratedProject } from "./projects.ts";

type Status = "pending" | "replied" | "failed" | "canceled";
type Exchange = {
  id: string;
  project_id: string;
  sender_agent_id: string;
  recipient_agent_id: string;
  sender_run_id: string;
  recipient_run_id: string;
  question: string;
  status: Status;
  answer: string | null;
};
type TerminalExchange = Exchange & { sender_status: Run["status"]; recipient_status: Run["status"] };
export type AgentReply = {
  agentId: string;
  exchangeId: string;
  status: Status;
  reply: string | null;
  reason?: string;
};

function getExchange(db: Db, id: string) {
  return db.get<Exchange>("SELECT * FROM agent_exchanges WHERE id = ?", id);
}

function record(db: Db, exchange: Exchange, type: string, extra: object = {}) {
  const pair = db.all<{ id: string; conversation_id: string }>(
    "SELECT id, conversation_id FROM runs WHERE id IN (?, ?)",
    exchange.sender_run_id,
    exchange.recipient_run_id,
  );
  const details = {
    exchangeId: exchange.id,
    projectId: exchange.project_id,
    senderAgentId: exchange.sender_agent_id,
    recipientAgentId: exchange.recipient_agent_id,
    ...extra,
  };
  for (const run of pair) db.event(run.conversation_id, run.id, "agent." + type, details);
}

export function startExchange(db: Db, run: Run, callId: string, recipientId: string, question: string) {
  return db.transaction(() => enqueueExchange(db, run, callId, recipientId, question, false));
}

function enqueueExchange(db: Db, run: Run, callId: string, recipientId: string, question: string, delegated: boolean) {
  const id = run.id + ":" + createHash("sha256").update(callId).digest("hex");
  const sender = conversation(db, run.conversation_id).agent_id;
  if (sender === recipientId) throw new HttpError(400, "Choose another agent in this project");
  const membership = db.get<{ project_id: string; sender_name: string }>(
    `SELECT source.project_id, a.name AS sender_name
       FROM project_agents source JOIN project_agents target ON source.project_id = target.project_id
       JOIN agents a ON a.id = source.agent_id
       WHERE source.agent_id = ? AND target.agent_id = ?`,
    sender,
    recipientId,
  );
  if (!membership) throw new HttpError(403, "Agents can only contact peers in the same project");
  const existing = getExchange(db, id);
  if (existing) {
    if (existing.recipient_agent_id !== recipientId || existing.question !== question) {
      throw new HttpError(409, "This agent request ID is already in use");
    }
    return existing;
  }
  const current = db.get<Run>("SELECT * FROM runs WHERE id = ?", run.id);
  if (current?.status !== "running" || current.stop_requested) throw new HttpError(409, "Run is no longer active");
  // A chain of outstanding consultations may not lead back to its sender.
  const cycle = db.get(
    `WITH RECURSIVE dependencies(agent_id) AS (
      SELECT ? UNION
      SELECT e.recipient_agent_id FROM agent_exchanges e JOIN dependencies d ON d.agent_id = e.sender_agent_id
      WHERE e.project_id = ? AND e.status = 'pending'
    ) SELECT agent_id FROM dependencies WHERE agent_id = ?`,
    recipientId,
    membership.project_id,
    sender,
  );
  if (cycle) throw new HttpError(409, "That request would make agents wait on each other");
  const target = agentConversation(db, recipientId);
  const header =
    (delegated ? "Delegated task from the project orchestrator " : "Project message from ") +
    JSON.stringify(membership.sender_name) +
    " (agent " +
    sender +
    "). ";
  const instruction = delegated
    ? "Complete the assigned work and return the result to that agent. Include any artifact paths and blockers."
    : "Reply directly to that agent.";
  const child = enqueue(db, target.id, header + instruction + "\n\n" + question, "agent", null, undefined, sender);
  db.run(
    `INSERT INTO agent_exchanges VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`,
    id,
    membership.project_id,
    sender,
    recipientId,
    run.id,
    child.id,
    question,
    db.clock(),
  );
  const exchange = getExchange(db, id)!;
  record(db, exchange, "request", { question, delegated });
  return exchange;
}

type Assignment = { agentId: string; task: string };

export function startDelegation(db: Db, run: Run, callId: string, assignments: Assignment[]) {
  return db.transaction(() => {
    const sender = conversation(db, run.conversation_id).agent_id;
    if (!orchestratedProject(db, sender))
      throw new HttpError(403, "Only the assigned project orchestrator can delegate tasks");
    return assignments.map(({ agentId, task }, index) =>
      enqueueExchange(db, run, JSON.stringify(["delegate", callId, index]), agentId, task, true),
    );
  });
}

function finish(db: Db, exchange: Exchange, status: Exclude<Status, "pending">, answer: string | null) {
  const changed = db.run(
    "UPDATE agent_exchanges SET status = ?, answer = ? WHERE id = ? AND status = 'pending'",
    status,
    answer,
    exchange.id,
  );
  if (changed.changes) record(db, exchange, status === "replied" ? "reply" : status, answer ? { answer } : {});
  return Boolean(changed.changes);
}

function cancel(db: Db, exchange: Exchange) {
  if (!finish(db, exchange, "canceled", null)) return;
  const child = db.get<Run>("SELECT * FROM runs WHERE id = ?", exchange.recipient_run_id)!;
  if (child.status === "queued") {
    setRunState(db, child, "stopped");
  } else if (["running", "waiting"].includes(child.status) && !child.stop_requested) {
    db.run("UPDATE runs SET stop_requested = 1 WHERE id = ?", child.id);
    db.event(child.conversation_id, child.id, "run.stopping", {});
  }
}

export function settleAgentExchanges(db: Db) {
  if (!db.get("SELECT id FROM agent_exchanges WHERE status = 'pending' LIMIT 1")) return;
  db.transaction(() => {
    const exchanges = db.all<TerminalExchange>(
      `SELECT e.*, s.status AS sender_status, r.status AS recipient_status
       FROM agent_exchanges e JOIN runs s ON s.id = e.sender_run_id JOIN runs r ON r.id = e.recipient_run_id
       WHERE e.status = 'pending' AND
         (s.status IN ('completed','stopped','failed','interrupted') OR r.status IN ('completed','stopped','failed','interrupted'))`,
    );
    for (const exchange of exchanges) {
      if (exchange.recipient_status === "completed") {
        const reply = db.get<{ text: string }>(
          `SELECT text FROM messages WHERE run_id = ? AND role = 'assistant' AND kind IN ('result','question','message')
           ORDER BY CASE kind WHEN 'result' THEN 0 ELSE 1 END, seq DESC LIMIT 1`,
          exchange.recipient_run_id,
        );
        finish(db, exchange, reply ? "replied" : "failed", reply?.text ?? null);
      } else if (["stopped", "failed", "interrupted"].includes(exchange.recipient_status)) {
        finish(db, exchange, "failed", null);
      } else {
        cancel(db, exchange);
      }
    }
  });
}

async function waitForReplies(
  db: Db,
  run: Run,
  exchanges: Exchange[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<AgentReply[]> {
  const results = (reason?: string) =>
    exchanges.map((exchange) => {
      const current = getExchange(db, exchange.id)!;
      return {
        agentId: current.recipient_agent_id,
        exchangeId: current.id,
        status: current.status,
        reply: current.answer,
        ...(current.status === "canceled" && reason ? { reason } : {}),
      };
    });
  const cancelPending = () =>
    db.transaction(() => {
      for (const exchange of exchanges) cancel(db, exchange);
    });
  const wait = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    for (;;) {
      wait.throwIfAborted();
      const current = results();
      if (current.every((result) => result.status !== "pending")) return current;
      if (hasGuidance(db, run)) {
        cancelPending();
        return results("User guidance is pending");
      }
      await sleep(120, undefined, { signal: wait });
    }
  } catch (error) {
    cancelPending();
    if (!wait.aborted || signal.aborted) throw error;
    return results("The agent did not reply in time");
  }
}

export async function askAgent(
  db: Db,
  run: Run,
  callId: string,
  agentId: string,
  question: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const exchange = startExchange(db, run, callId, agentId, question);
  const [reply] = await waitForReplies(db, run, [exchange], signal, 90_000);
  return reply;
}

export async function delegateTasks(db: Db, run: Run, callId: string, assignments: Assignment[], signal: AbortSignal) {
  signal.throwIfAborted();
  const exchanges = startDelegation(db, run, callId, assignments);
  return waitForReplies(db, run, exchanges, signal, 300_000);
}
