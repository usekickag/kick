import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { z } from "zod";
import { bridgeAuthentication } from "./bridge-auth.ts";
import type { Db } from "./database.ts";
import {
  agentConversation, conversation, createTeamAgent, deleteMessage, personalConversation, react, requestStop, searchMessages, snapshot, submit, submitToProject,
} from "./chat.ts";
import { personalAgentId } from "./database.ts";
import {
  bridgeOnline, claimCommand, closeBrowserDirect, directStatus, getCommandResult, hello, newGrant,
  renewBrowserDirect, reportCommand, revokeGrant,
} from "./direct.ts";
import type { BrowserSession } from "./direct.ts";
import { secret } from "./credentials.ts";
import { errorResponse, hasBearer, HttpError, readBody, readJson, requireBearer, send } from "./http.ts";
import { getSkill, saveMemory, saveSkill } from "./knowledge.ts";
import type { ModelInfo, ModelSelection } from "./model.ts";
import { effortLevels, modelId } from "./model-catalog.ts";
import { keyInput, providerId, providerPresets } from "./model-providers.ts";
import { profilePatch, readProfile, updateProfile } from "./profile.ts";
import { reactions } from "./reactions.ts";
import { addToProject, createProject, project, projectMembers, setOrchestrator } from "./projects.ts";
import { editSchedule, newSchedule, scheduleHistory, taskFields } from "./schedules.ts";
import type { VirtualClient } from "./tools.ts";

const id = z.uuid();
const agentIdInput = z.union([z.literal(personalAgentId), id]);
const note = z.string().trim().min(1).max(2000);
const file = z.string().trim().min(1).max(500);
const text = z.string().trim().min(1).max(16_000);
const title = z.string().trim().min(1).max(120);
const messageInput = z.object({
  id, text, skillId: id.optional(), mode: z.enum(["steer", "followup"]).default("steer"),
});
const scheduleInput = taskFields.extend({ skillId: id.optional(), agentId: agentIdInput.optional() });

async function input<T>(req: IncomingMessage, schema: z.ZodType<T>) {
  return checked(await readJson(req), schema);
}

function checked<T>(body: unknown, schema: z.ZodType<T>) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid request");
  return parsed.data;
}

type EventRow = { id: number; type: string; data: string; run_id: string | null; created_at: number };
function events(db: Db, room: string, cursor: number) {
  return db.all<EventRow>(`SELECT id, type, data, run_id, created_at FROM events
      WHERE conversation_id = ? AND id > ? ORDER BY id LIMIT 200`, room, cursor)
    .map((row) => ({ ...row, data: JSON.parse(row.data) as unknown }));
}

function sse(db: Db, room: string, cursor: number, res: ServerResponse) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
  });
  res.write(": Kick connected\n\n");
  let blocked = false;
  let closed = false;
  const pump = () => {
    if (closed || blocked || res.destroyed) return;
    if (!db.raw.isOpen) {
      res.end();
      return;
    }
    try {
      for (const event of events(db, room, cursor)) {
        cursor = event.id;
        const written = res.write("id: " + cursor + "\ndata: " + JSON.stringify(event) + "\n\n");
        if (!written) { blocked = true; break; }
      }
    } catch (error) {
      console.error("Event stream read failed", error);
      res.destroy();
    }
  };
  const timer = setInterval(pump, 160);
  const keepAlive = setInterval(() => {
    if (!closed && !blocked && !res.destroyed) blocked = !res.write(": heartbeat\n\n");
  }, 15_000);
  const drain = () => { blocked = false; pump(); };
  const cleanup = () => {
    closed = true;
    clearInterval(timer);
    clearInterval(keepAlive);
    res.removeListener("drain", drain);
  };
  res.on("drain", drain);
  res.once("finish", cleanup);
  res.once("close", cleanup);
  pump();
}

type Dependencies = {
  db: Db; virtual: VirtualClient; apiToken: string; bridgeToken: string;
  browserToken?: string;
  model?: ModelInfo;
  models?: ModelSelection;
};

export function app({ db, virtual, apiToken, bridgeToken, browserToken = secret("KICK_BROWSER_TOKEN"), model, models }: Dependencies) {
  if (browserToken && (browserToken.length < 24 || browserToken === apiToken || browserToken === bridgeToken)) {
    throw new Error("KICK_BROWSER_TOKEN must be at least 24 characters and distinct from other service tokens");
  }
  const signedOut = new Map<string, number>();
  const authenticateBridge = bridgeAuthentication(bridgeToken);
  return createServer((req, res) => void (async () => {
    const url = new URL(req.url ?? "/", "http://kick");
    let segments: string[];
    try { segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent); }
    catch { throw new HttpError(400, "Malformed URL path"); }
    let [area, key, action] = segments;
    if (segments.length > 4 || (segments.length === 4 && (area !== "agents" || action !== "chat"))) {
      throw new HttpError(404, "Unknown Kick API route");
    }
    const method = req.method;
    if (method === "GET" && url.pathname === "/health") {
      send(res, 200, { ok: true, service: "Kick worker", bridgeOnline: bridgeOnline(db) });
      return;
    }
    if (area === "bridge") {
      if (method !== "POST" || segments.length !== 2 || !["hello", "claim", "report"].includes(key)) {
        throw new HttpError(404, "Unknown bridge route");
      }
      const peer = await authenticateBridge(req, res, key);
      try {
        const message = peer.json();
        if (key === "hello") {
          const info = checked(message, z.object({
            platform: z.enum(["windows", "macos", "linux"]),
            shell: z.string().min(1).max(200), cwd: z.string().min(1).max(1000),
          }));
          const session = randomUUID();
          hello(db, { ...info, session });
          peer.send(200, { session });
        } else if (key === "claim") {
          const body = checked(message, z.object({ session: id, ready: z.boolean() }));
          peer.send(200, claimCommand(db, body.session, body.ready));
        } else {
          const body = checked(message, z.object({
            session: id, id: z.string().min(1).max(400),
            status: z.enum(["running", "completed", "rejected"]),
            result: z.object({
              stdout: z.string().max(65_536), stderr: z.string().max(65_536),
              exitCode: z.int().nullable(), error: z.string().max(2000).optional(),
            }).optional(),
          }));
          reportCommand(db, body.session, body.id, body.status, body.result);
          peer.send(200, { ok: true });
        }
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        peer.send(error.status, { error: error.message });
      }
      return;
    }
    let browser: BrowserSession | undefined;
    if (browserToken && hasBearer(req, browserToken)) {
      const sessionId = id.safeParse(req.headers["x-kick-browser-session"]);
      const expiresAt = Number(req.headers["x-kick-browser-expires"]);
      const now = db.clock();
      if (!sessionId.success || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt - now > 12 * 60 * 60_000) {
        throw new HttpError(401, "A valid browser session is required");
      }
      for (const [endedId, deadline] of signedOut) {
        if (deadline <= now) signedOut.delete(endedId);
      }
      if (area === "browser-session" && segments.length === 1 && method === "DELETE") {
        signedOut.set(sessionId.data, expiresAt);
        closeBrowserDirect(db, { id: sessionId.data, expiresAt });
        send(res, 200, { ok: true });
        return;
      }
      if (signedOut.has(sessionId.data)) throw new HttpError(401, "This browser session ended");
      browser = { id: sessionId.data, expiresAt };
      if (area === "browser-session" && segments.length === 1 && method === "POST") {
        send(res, 200, { active: renewBrowserDirect(db, browser) });
        return;
      }
    } else {
      requireBearer(req, apiToken);
    }
    if (area === "profile" && !key && method === "GET") {
      send(res, 200, readProfile(db, true));
      return;
    }
    if (area === "profile" && key === "name" && !action && method === "GET") {
      send(res, 200, { username: readProfile(db).username });
      return;
    }
    if (area === "profile" && !key && method === "PATCH") {
      const changes = await input(req, profilePatch);
      updateProfile(db, changes);
      send(res, 200, { ok: true });
      return;
    }
    if (area === "providers" && !key && method === "GET") {
      send(res, 200, models?.providers ?? []);
      return;
    }
    if (area === "providers" && !key && method === "POST") {
      if (!models) throw new HttpError(409, "Model selection is unavailable.");
      const provider = await models.saveKey(await input(req, keyInput));
      db.event(personalConversation(db).id, null, "model.changed", models.info());
      send(res, 200, provider);
      return;
    }
    if (area === "model" && !key && method === "GET") {
      send(res, 200, { model: models?.info() ?? model ?? null, providers: models?.providers ?? [], presets: providerPresets });
      return;
    }
    if (area === "models" && !key && method === "GET") {
      if (!models) throw new HttpError(409, "Model selection is unavailable.");
      send(res, 200, await models.catalog(url.searchParams.get("provider") ?? undefined));
      return;
    }
    if (area === "model" && !key && method === "PATCH") {
      if (!models) throw new HttpError(409, "Model selection is unavailable.");
      const { name, effort: requestedEffort, providerId: requested } = await input(req, z.object({
        name: modelId, effort: z.enum(effortLevels).optional(), providerId: providerId.optional(),
      }));
      const id = requested ?? models.info().providerId;
      const provider = models.providers.find(item => item.id === id);
      if (!provider) throw new HttpError(400, "Unknown model provider.");
      let effort = requestedEffort;
      if (!provider.manual || effort) {
        const entry = (await models.catalog(id)).find(item => item.id === name);
        if (!entry) throw new HttpError(400, "This model isn’t available for your key.");
        if (entry.defaultEffort === "on" || entry.defaultEffort === "off") effort ??= entry.defaultEffort;
        if (effort && !entry.efforts.includes(effort)) {
          throw new HttpError(400, "This model doesn’t support that effort level.");
        }
      }
      const selected = db.transaction(() => {
        const info = models.select(name, effort, id);
        db.event(personalConversation(db).id, null, "model.changed", info);
        return info;
      });
      send(res, 200, selected);
      return;
    }
    if (area === "projects") {
      if (!key && method === "GET") {
        send(res, 200, db.all("SELECT * FROM projects ORDER BY created_at, rowid"));
        return;
      }
      if (!key && method === "POST") {
        send(res, 201, createProject(db, (await input(req, z.object({ name: title }))).name));
        return;
      }
      if (key && !action && method === "GET") {
        send(res, 200, project(db, key));
        return;
      }
      if (key && !action && method === "PATCH") {
        const body = await input(req, z.object({ orchestratorAgentId: agentIdInput.nullable() }));
        send(res, 200, setOrchestrator(db, key, body.orchestratorAgentId));
        return;
      }
      if (key && action === "chat" && method === "GET") {
        const agentId = project(db, key).orchestrator_agent_id;
        if (!agentId) throw new HttpError(409, "Assign a project orchestrator to open its chat");
        send(res, 200, snapshot(db, agentConversation(db, agentId).id));
        return;
      }
      if (key && action === "messages" && method === "POST") {
        const message = await input(req, messageInput);
        send(res, 202, submitToProject(db, key, message, browser?.id));
        return;
      }
      if (key && action === "agents" && method === "GET") {
        send(res, 200, projectMembers(db, key));
        return;
      }
      if (key && action === "agents" && method === "POST") {
        const { agentId } = await input(req, z.object({ agentId: agentIdInput }));
        send(res, 200, addToProject(db, key, agentId));
        return;
      }
      if (key && action === "exchanges" && method === "GET") {
        project(db, key);
        send(res, 200, db.all("SELECT * FROM agent_exchanges WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100", key));
        return;
      }
    } else if (area === "personal" && key === "messages" && action && (method === "PATCH" || method === "DELETE")) {
      const seq = checked(action, z.coerce.number().int().positive());
      const room = personalConversation(db).id;
      if (method === "DELETE") deleteMessage(db, room, seq);
      else {
        const { reaction } = await input(req, z.object({ reaction: z.enum(reactions).nullable() }).strict());
        react(db, room, seq, "user", reaction);
      }
      send(res, 200, { ok: true });
      return;
    } else if (area === "personal" && !action) {
      if (method === "GET" && !key) {
        send(res, 200, { ...snapshot(db, personalConversation(db).id), model: models?.info() ?? model ?? null,
          providers: models?.providers ?? [] });
        return;
      }
      action = key;
      key = personalConversation(db).id;
      area = "conversations";
    } else if (area === "agents") {
      if (!key && method === "GET") {
        send(res, 200, db.all(`SELECT a.*, c.id AS chat_id, p.project_id FROM agents a
          JOIN conversations c ON c.agent_id = a.id LEFT JOIN project_agents p ON p.agent_id = a.id
          ORDER BY a.kind, a.created_at`));
        return;
      }
      if (!key && method === "POST") {
        const body = await input(req, z.object({ name: title, projectId: id.optional() }));
        send(res, 201, createTeamAgent(db, body.name, body.projectId));
        return;
      }
      if (key && action === "chat") {
        action = segments[3];
        key = agentConversation(db, key).id;
        area = "conversations";
      }
    }
    if (area === "conversations") {
      if (!key && method === "GET") {
        send(res, 200, [personalConversation(db)]);
        return;
      }
      if (!key && method === "POST") {
        send(res, 200, personalConversation(db));
        return;
      }
      if (key && !action && method === "GET") {
        send(res, 200, snapshot(db, key));
        return;
      }
      if (key && action === "messages" && method === "POST") {
        const message = await input(req, messageInput);
        send(res, 202, submit(db, key, message, browser?.id));
        return;
      }
      if (key && (action === "events" || action === "activity") && method === "GET") {
        const chat = conversation(db, key);
        const after = Number(req.headers["last-event-id"] ?? url.searchParams.get("after") ?? "0");
        if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, "Invalid event cursor");
        if (action === "events") sse(db, chat.id, after, res);
        else send(res, 200, events(db, chat.id, after));
        return;
      }
      if (key && action === "direct" && method === "GET") {
        if (!browser) throw new HttpError(403, "Direct requires a signed-in browser session");
        send(res, 200, directStatus(db, key, browser));
        return;
      }
      if (key && action === "direct" && method === "POST") {
        if (!browser) throw new HttpError(403, "Direct requires a signed-in browser session");
        const duration = await input(req, z.union([
          z.object({ seconds: z.int().min(1).max(3600) }),
          z.object({ minutes: z.union([z.literal(10), z.literal(30), z.literal(60)]) }),
        ]));
        if (signedOut.has(browser.id)) throw new HttpError(401, "This browser session ended");
        send(res, 201, newGrant(db, key, "seconds" in duration ? duration.seconds / 60 : duration.minutes, browser));
        return;
      }
    }
    if (area === "direct" && key && method === "DELETE") {
      if (!browser) throw new HttpError(403, "Direct requires a signed-in browser session");
      revokeGrant(db, key, browser);
      send(res, 200, { ok: true });
      return;
    }
    if (area === "direct" && key === "commands" && action && method === "GET") {
      if (!browser) throw new HttpError(403, "Direct requires a signed-in browser session");
      send(res, 200, getCommandResult(db, action, browser));
      return;
    }
    if (area === "runs" && key && action === "stop" && method === "POST") {
      requestStop(db, key);
      send(res, 202, { ok: true });
      return;
    }
    if (area === "search" && method === "GET") {
      const { id: chatId } = agentConversation(db, url.searchParams.get("agentId") ?? personalAgentId);
      send(res, 200, searchMessages(db, url.searchParams.get("q") ?? "", chatId));
      return;
    }
    if (area === "memory") {
      const { agent_id: agentId } = agentConversation(db, url.searchParams.get("agentId") ?? personalAgentId);
      if (!key && method === "GET") {
        send(res, 200, db.all("SELECT * FROM memory WHERE agent_id = ? ORDER BY updated_at DESC", agentId));
        return;
      }
      if (!key && method === "POST") {
        const body = await input(req, z.object({ text: note }));
        send(res, 201, saveMemory(db, body.text, { agentId }));
        return;
      }
      if (key && method === "PATCH") {
        const body = await input(req, z.object({ text: note }));
        if (!db.get("SELECT id FROM memory WHERE id = ? AND agent_id = ?", key, agentId)) throw new HttpError(404, "Memory not found");
        send(res, 200, saveMemory(db, body.text, { id: key, agentId }));
        return;
      }
      if (key && method === "DELETE") {
        db.run("DELETE FROM memory WHERE id = ? AND agent_id = ?", key, agentId);
        send(res, 200, { ok: true });
        return;
      }
    }
    if (area === "skills") {
      if (!key && method === "GET") {
        send(res, 200, db.all("SELECT * FROM skills ORDER BY updated_at DESC"));
        return;
      }
      if ((!key && method === "POST") || (key && method === "PATCH")) {
        const fields = await input(req, z.object({ name: title, markdown: z.string().trim().min(1).max(30_000) }));
        if (key) getSkill(db, key);
        send(res, key ? 200 : 201, saveSkill(db, fields, key));
        return;
      }
      if (key && method === "DELETE") {
        const linked = db.get("SELECT id FROM schedules WHERE skill_id = ? AND status IN ('active','paused')", key);
        if (linked) throw new HttpError(409, "Cancel the schedule or keep its skill");
        db.run("DELETE FROM skills WHERE id = ?", key);
        send(res, 200, { ok: true });
        return;
      }
    }
    if (area === "schedules") {
      if (!key && method === "GET") {
        send(res, 200, db.all("SELECT * FROM schedules ORDER BY created_at DESC"));
        return;
      }
      if (!key && method === "POST") {
        send(res, 201, newSchedule(db, await input(req, scheduleInput)));
        return;
      }
      if (key && action === "history" && method === "GET") {
        send(res, 200, scheduleHistory(db, key));
        return;
      }
      if (key && method === "PATCH") {
        const body = await input(req, taskFields.partial().extend({ status: z.enum(["active", "paused", "canceled"]).optional() }));
        send(res, 200, editSchedule(db, key, body));
        return;
      }
    }
    if (area === "artifacts" && (method === "GET" || method === "PUT")) {
      const path = file.safeParse(url.searchParams.get("path"));
      if (!path.success) throw new HttpError(400, "A relative artifact path is required");
      const upstream = "/artifact?path=" + encodeURIComponent(path.data);
      if (method === "PUT") {
        const contents = await readBody(req, 16 * 1024 * 1024);
        const response = await virtual.upload(upstream, contents);
        send(res, response.ok ? 201 : response.status, await response.json());
        return;
      }
      const controller = new AbortController();
      res.on("close", () => controller.abort());
      const response = await virtual.request(upstream, controller.signal);
      res.writeHead(200, {
        "content-type": response.headers.get("content-type") ?? "application/octet-stream",
        "content-disposition": response.headers.get("content-disposition") ?? "attachment",
        "cache-control": "no-store",
      });
      if (!response.body) res.end();
      else {
        const stream = Readable.fromWeb(response.body as unknown as ReadableStream<Uint8Array>);
        stream.on("error", () => res.destroy());
        res.on("close", () => stream.destroy());
        stream.pipe(res);
      }
      return;
    }
    throw new HttpError(404, "Unknown Kick API route");
  })().catch((error: unknown) => errorResponse(res, error)));
}
