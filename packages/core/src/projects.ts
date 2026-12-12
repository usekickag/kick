import { randomUUID } from "node:crypto";
import type { Db } from "./database.ts";
import { HttpError } from "./http.ts";

type Project = { id: string; name: string; created_at: number; orchestrator_agent_id: string | null };
type Peer = { id: string; name: string; kind: string; chat_id: string };

export function project(db: Db, id: string) {
  const found = db.get<Project>("SELECT * FROM projects WHERE id = ?", id);
  if (!found) throw new HttpError(404, "Project not found");
  return found;
}

export function createProject(db: Db, name: string) {
  const created = { id: randomUUID(), name, created_at: db.clock(), orchestrator_agent_id: null };
  db.run("INSERT INTO projects(id, name, created_at) VALUES (?, ?, ?)", created.id, created.name, created.created_at);
  return created;
}

export function setOrchestrator(db: Db, projectId: string, agentId: string | null) {
  return db.transaction(() => {
    project(db, projectId);
    if (agentId && !db.get("SELECT 1 FROM project_agents WHERE project_id = ? AND agent_id = ?", projectId, agentId)) {
      throw new HttpError(409, "Choose an agent in this project as its orchestrator");
    }
    db.run("UPDATE projects SET orchestrator_agent_id = ? WHERE id = ?", agentId, projectId);
    return project(db, projectId);
  });
}

export function orchestratedProject(db: Db, agentId: string) {
  return db.get<Project>(
    `SELECT p.* FROM projects p JOIN project_agents m ON m.project_id = p.id
     WHERE p.orchestrator_agent_id = ? AND m.agent_id = ?`,
    agentId,
    agentId,
  );
}

export function projectMembers(db: Db, projectId: string) {
  project(db, projectId);
  return db.all<Peer>(
    `SELECT a.id, a.name, a.kind, c.id AS chat_id FROM project_agents p
     JOIN agents a ON a.id = p.agent_id JOIN conversations c ON c.agent_id = a.id
     WHERE p.project_id = ? ORDER BY a.created_at, a.id`,
    projectId,
  );
}

export function addToProject(db: Db, projectId: string, agentId: string) {
  project(db, projectId);
  if (!db.get("SELECT id FROM agents WHERE id = ?", agentId)) throw new HttpError(404, "Agent not found");
  db.run("INSERT OR IGNORE INTO project_agents VALUES (?, ?)", agentId, projectId);
  const membership = db.get<{ project_id: string }>(
    "SELECT project_id FROM project_agents WHERE agent_id = ?",
    agentId,
  )!;
  if (membership.project_id !== projectId) throw new HttpError(409, "Agent already belongs to another project");
  return { agent_id: agentId, project_id: projectId };
}

export function peerAgents(db: Db, agentId: string) {
  return db.all<{ id: string; name: string }>(
    `SELECT a.id, a.name FROM project_agents own
     JOIN project_agents peer ON peer.project_id = own.project_id AND peer.agent_id <> own.agent_id
     JOIN agents a ON a.id = peer.agent_id WHERE own.agent_id = ? ORDER BY a.created_at, a.id`,
    agentId,
  );
}
