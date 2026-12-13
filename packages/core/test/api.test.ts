import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { Db } from "../src/database.ts";
import { app } from "../src/server.ts";
import { agentConversation, claimRun, createTeamAgent, personalConversation, react, searchMessages, setRunState, snapshot, submit } from "../src/chat.ts";
import { availableGrant, claimCommand, directStatus, getCommandResult, hello, newGrant, queueHostCommand, tickDirect } from "../src/direct.ts";
import { definitions, VirtualClient } from "../src/tools.ts";

const apiToken = "test-api-token-for-local-fixtures";
const bridgeToken = "test-bridge-token-for-local-fixtures";
const browserToken = "test-browser-token-for-local-fixtures";

async function start(db: Db) {
  const server = app({
    db, apiToken, bridgeToken, browserToken,
    virtual: new VirtualClient("http://127.0.0.1:1", "test-token"),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    url: "http://127.0.0.1:" + address.port,
    close: async () => {
      const result = once(server, "close");
      server.closeAllConnections();
      server.close();
      await result;
    },
  };
}

test("profile edits are private, partial, and cannot change Kick's picture", async t => {
  const db = new Db(":memory:");
  const server = await start(db);
  t.after(async () => { await server.close(); db.raw.close(); });
  const url = server.url + "/profile";
  const headers = { authorization: "Bearer " + apiToken, "content-type": "application/json" };
  const patch = (body: object) => fetch(url, { method: "PATCH", headers, body: JSON.stringify(body) });
  assert.equal((await fetch(url)).status, 401);
  const initial = await (await fetch(url, { headers })).json();
  assert.equal(initial.username, process.env.KICK_WEB_ACCOUNT_NAME?.trim() || "user");
  assert.equal(initial.pronouns, "they/them");
  assert.equal(initial.avatar, "");
  assert.equal((await patch({ username: " Sage ", pronouns: "she/they" })).status, 200);
  assert.equal((await patch({ interests: "Design", instructions: "Keep it short." })).status, 200);
  assert.equal((await patch({ username: " ", pronouns: "he/him" })).status, 400);
  assert.equal((await patch({ avatar: "data:image/svg+xml,<svg/>" })).status, 400);
  assert.equal((await patch({ agentAvatar: "custom" })).status, 400);
  assert.deepEqual(await (await fetch(url, { headers })).json(), {
    ...initial, username: "Sage", pronouns: "she/they", interests: "Design", instructions: "Keep it short.",
  });
  assert.deepEqual(await (await fetch(url + "/name", { headers })).json(), { username: "Sage" });
});

test("the schedule API can toggle Virtual independently of heartbeat status", async t => {
  const db = new Db(":memory:");
  const server = await start(db);
  t.after(async () => { await server.close(); db.raw.close(); });
  const url = server.url + "/schedules";
  const headers = { authorization: "Bearer " + apiToken, "content-type": "application/json" };
  const create = () => fetch(url, { method: "POST", headers, body: JSON.stringify({
    mode: "heartbeat", cadence: "interval", everyMinutes: 30, title: "Check in", prompt: "Check follow-ups",
  }) });
  const response = await create();
  assert.equal(response.status, 201);
  const { id, heartbeat_virtual } = await response.json() as { id: string; heartbeat_virtual: number };
  assert.equal(heartbeat_virtual, 0);
  assert.equal((await create()).status, 409);
  const patch = (body: object) => fetch(url + "/" + id, { method: "PATCH", headers, body: JSON.stringify(body) });
  assert.equal((await patch({ allowVirtual: "true" })).status, 400);
  assert.equal((await patch({ status: "paused" })).status, 200);
  for (const allowVirtual of [true, false]) {
    const updated = await patch({ allowVirtual });
    assert.equal(updated.status, 200);
    const result = await updated.json() as { heartbeat_virtual: number; status: string };
    assert.equal(result.heartbeat_virtual, Number(allowVirtual));
    assert.equal(result.status, "paused");
  }
});

test("the personal menu changes only the owner's reaction, stays silent and deletes the selected message", async t => {
  const db = new Db(":memory:");
  const server = await start(db);
  t.after(async () => { await server.close(); db.raw.close(); });
  const room = personalConversation(db).id;
  const other = agentConversation(db, createTeamAgent(db, "Scout").id).id;
  for (const chat of [room, other]) submit(db, chat, { id: randomUUID(), mode: "steer", text: "specificword" });
  const run = claimRun(db)!;
  const message = () => snapshot(db, room).messages[0];
  const seq = message().seq;
  const url = server.url + "/personal/messages/";
  const change = (target: number, body?: object) => fetch(url + target, {
    method: body ? "PATCH" : "DELETE", headers: { authorization: "Bearer " + apiToken, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal((await fetch(url + seq, { method: "DELETE" })).status, 401);
  assert.equal((await change(seq)).status, 409);
  setRunState(db, run, "completed");
  assert.equal((await change(snapshot(db, other).messages[0].seq, { reaction: "👍" })).status, 404);
  assert.equal((await change(seq, { reaction: "👀" })).status, 400);
  assert.equal((await change(seq, { reaction: "❤️", actor: "agent" })).status, 400);
  react(db, room, seq, "agent", "✅");
  for (const reaction of ["❤️", "👍", null]) {
    assert.equal((await change(seq, { reaction })).status, 200);
    assert.equal(message().user_reaction, reaction);
    assert.equal(message().agent_reaction, "✅");
  }
  assert.equal(snapshot(db, room).runs.length, 1);
  assert.equal(snapshot(db, room).messages.length, 1);
  assert.equal(searchMessages(db, "specificword", room).length, 1);
  assert.equal((await change(seq)).status, 200);
  assert.equal(searchMessages(db, "specificword", room).length, 0);
  assert.equal(snapshot(db, room).messages.length, 0);
  assert.equal(db.get("SELECT * FROM message_reactions WHERE message_seq = ?", seq), undefined);
  assert.equal((await change(seq, { reaction: "👍" })).status, 404);
});

test("API rejects unauthenticated writes and streams ordered events", async () => {
  const db = new Db(":memory:");
  const server = await start(db);
  try {
    const write = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "API test" }) };
    assert.equal((await fetch(server.url + "/conversations", write)).status, 401);
    const headers = { ...write.headers, authorization: "Bearer test-api-token-for-local-fixtures" };
    const created = await fetch(server.url + "/conversations", { ...write, headers });
    assert.equal(created.status, 200);
    const room = await created.json() as { id: string };
    const personal = await (await fetch(server.url + "/personal", { headers })).json() as { conversation: { id: string } };
    assert.equal(personal.conversation.id, room.id);
    const same = await (await fetch(server.url + "/conversations", { ...write, headers })).json() as { id: string };
    assert.equal(same.id, room.id);
    const path = server.url + "/conversations/" + room.id;
    const send = await fetch(path + "/messages", {
      ...write, headers, body: JSON.stringify({ id: randomUUID(), text: "Hello" }),
    });
    assert.equal(send.status, 202);
    const controller = new AbortController();
    const response = await fetch(path + "/events", { headers, signal: controller.signal });
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
    const reader = response.body!.getReader();
    try {
      let output = "";
      while (!output.includes("run.queued")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        output += new TextDecoder().decode(chunk.value);
      }
      assert.match(output, /message\.created[\s\S]+run\.queued/);
    } finally {
      try { await reader.cancel(); }
      finally {
        controller.abort();
        reader.releaseLock();
      }
    }
  } finally {
    await server.close();
    db.raw.close();
  }
});

test("oversized JSON is rejected with a 413 for fixed and streamed bodies", async () => {
  const db = new Db(":memory:");
  const server = await start(db);
  const text = "a".repeat(513 * 1024);
  const headers = { authorization: "Bearer test-api-token-for-local-fixtures", "content-type": "application/json" };
  try {
    const url = server.url + "/personal/messages";
    const fixed = await fetch(url, { method: "POST", headers, body: text });
    assert.equal(fixed.status, 413);
    await fixed.text();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    const streamed: RequestInit & { duplex: "half" } = { method: "POST", headers, body, duplex: "half" };
    const response = await fetch(url, streamed);
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: "Request body is too large" });
  } finally {
    await server.close();
    db.raw.close();
  }
});

test("Team agent endpoints address one project, one stable chat, and separate memory", async () => {
  const db = new Db(":memory:");
  const server = await start(db);
  const headers = { "content-type": "application/json", authorization: "Bearer test-api-token-for-local-fixtures" };
  const send = { method: "POST", headers };
  try {
    const newProject = await fetch(server.url + "/projects", { ...send, body: JSON.stringify({ name: "Launch" }) });
    assert.equal(newProject.status, 201);
    const project = await newProject.json() as { id: string };
    const newAgent = await fetch(server.url + "/agents", {
      ...send, body: JSON.stringify({ name: "Analyst", projectId: project.id }),
    });
    assert.equal(newAgent.status, 201);
    const agent = await newAgent.json() as { id: string; chat_id: string };
    const members = await (await fetch(server.url + "/projects/" + project.id + "/agents", { headers })).json() as { id: string }[];
    assert.deepEqual(members.map((member) => member.id), [agent.id]);
    const chatPath = server.url + "/agents/" + agent.id + "/chat";
    const first = await (await fetch(chatPath, { headers })).json() as { conversation: { id: string } };
    assert.equal(first.conversation.id, agent.chat_id);
    const message = await fetch(chatPath + "/messages", {
      ...send, body: JSON.stringify({ id: randomUUID(), text: "Review our sources." }),
    });
    assert.equal(message.status, 202);
    const again = await (await fetch(chatPath, { headers })).json() as { conversation: { id: string }; messages: unknown[] };
    assert.equal(again.conversation.id, first.conversation.id);
    assert.equal(again.messages.length, 1);
    const brief = await (await fetch(server.url + "/personal", { headers })).json() as { messages: unknown[] };
    assert.deepEqual(brief.messages, []);
    assert.deepEqual(await (await fetch(server.url + "/search?q=sources", { headers })).json(), []);
    const search = await (await fetch(server.url + "/search?q=sources&agentId=" + agent.id, { headers })).json() as unknown[];
    assert.equal(search.length, 1);
    const memoryUrl = server.url + "/memory?agentId=" + agent.id;
    assert.equal((await fetch(memoryUrl, { ...send, body: JSON.stringify({ text: "Provide source dates." }) })).status, 201);
    assert.deepEqual(await (await fetch(server.url + "/memory", { headers })).json(), []);
  } finally {
    await server.close();
    db.raw.close();
  }
});

test("a project can assign or clear its orchestrator and route requests to the assigned chat", async () => {
  const db = new Db(":memory:");
  const server = await start(db);
  const headers = { "content-type": "application/json", authorization: "Bearer test-api-token-for-local-fixtures" };
  async function json(path: string, method: string, body?: object) {
    return fetch(server.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  try {
    const item = await (await json("/projects", "POST", { name: "Release" })).json() as { id: string; orchestrator_agent_id: string | null };
    assert.equal(item.orchestrator_agent_id, null);
    const path = "/projects/" + item.id;
    const request = { id: randomUUID(), text: "Check the launch plan." };
    assert.equal((await json(path + "/messages", "POST", request)).status, 409);
    const lead = await (await json("/agents", "POST", { name: "Lead", projectId: item.id }))
      .json() as { id: string; chat_id: string };
    const outsider = await (await json("/agents", "POST", { name: "Other" })).json() as { id: string };
    assert.equal((await json(path, "PATCH", { orchestratorAgentId: outsider.id })).status, 409);
    const assigned = await (await json(path, "PATCH", { orchestratorAgentId: lead.id })).json() as { orchestrator_agent_id: string };
    assert.equal(assigned.orchestrator_agent_id, lead.id);
    const accepted = await json(path + "/messages", "POST", request);
    assert.equal(accepted.status, 202);
    assert.equal((await accepted.json() as { chatId: string }).chatId, lead.chat_id);
    const snapshot = await (await json(path + "/chat", "GET")).json() as { conversation: { id: string }; messages: { text: string }[] };
    assert.equal(snapshot.conversation.id, lead.chat_id);
    assert.equal(snapshot.messages[0].text, request.text);
    assert.equal((await json(path, "PATCH", { orchestratorAgentId: null })).status, 200);
    const replay = await (await json(path + "/messages", "POST", request)).json() as { duplicate: boolean; chatId: string };
    assert.equal(replay.duplicate, true);
    assert.equal(replay.chatId, lead.chat_id);
    assert.equal((await json(path + "/messages", "POST", { ...request, id: randomUUID() })).status, 409);
  } finally {
    await server.close();
    db.raw.close();
  }
});

async function eventually(predicate: () => boolean) {
  const expires = Date.now() + 10_000;
  while (Date.now() < expires) {
    if (predicate()) return;
    await sleep(100);
  }
  assert.fail("Timed out waiting for the local bridge");
}

test("Direct is limited to the browser session that granted it and ends at sign-out", async (t) => {
  let now = Date.now();
  const db = new Db(":memory:", () => now);
  const server = await start(db);
  t.after(async () => { await server.close(); db.raw.close(); });
  const bridge = randomUUID();
  hello(db, { session: bridge, platform: "windows", shell: "powershell", cwd: "C:\\work" });
  const browserId = randomUUID();
  const owner = { "x-kick-browser-session": browserId, "x-kick-browser-expires": String(now + 60_000) };
  const headers = { ...owner, authorization: "Bearer " + browserToken };
  const other = { ...headers, "x-kick-browser-session": randomUUID() };
  const connector = { ...owner, authorization: "Bearer " + apiToken };
  function call(path: string, credentials: Record<string, string>, method = "GET", body?: object) {
    return fetch(server.url + path, { method, headers: { ...credentials, "content-type": "application/json" }, body: JSON.stringify(body) });
  }
  const duration = { seconds: 60 };
  assert.equal((await call("/personal/direct", connector, "POST", duration)).status, 403);
  assert.equal((await call("/personal/direct", connector)).status, 403);
  assert.equal((await call("/personal/messages", headers, "POST", { id: randomUUID(), text: "Browser request" })).status, 202);
  const run = claimRun(db)!;
  assert.equal(run.browser_session_id, browserId);
  const created = await call("/personal/direct", headers, "POST", duration);
  assert.equal(created.status, 201);
  const grant = await created.json() as { id: string };
  assert("direct_shell" in definitions(db, run));
  assert.equal((await call("/personal/direct", other, "POST", duration)).status, 409);
  assert.equal((await call("/direct/" + grant.id, other, "DELETE")).status, 404);
  assert.equal((await call("/personal/messages", headers, "POST", { id: randomUUID(), text: "Browser guidance" })).status, 202);
  assert.equal(availableGrant(db, run)?.id, grant.id);
  for (const credentials of [connector, other]) {
    const queued = randomUUID();
    queueHostCommand(db, run, queued, "Write-Output 'test'", null);
    const input = { id: randomUUID(), text: "Continue the shared request" };
    const steered = await call("/personal/messages", credentials, "POST", input);
    assert.equal(steered.status, 202);
    const { runId } = await steered.json() as { runId: string };
    assert.equal(runId, run.id);
    assert(!("direct_shell" in definitions(db, run)));
    assert.equal(claimCommand(db, bridge, true).command, null);
    assert.equal(getCommandResult(db, queued).status, "rejected");
    assert.equal((await call("/personal/direct", headers, "POST", duration)).status, 201);
    const duplicate = await call("/personal/messages", credentials, "POST", input);
    assert.equal((await duplicate.json() as { duplicate: boolean }).duplicate, true);
    assert("direct_shell" in definitions(db, run));
  }
  assert.equal(db.get<{ count: number }>("SELECT count(*) AS count FROM runs")?.count, 1);
  queueHostCommand(db, run, "unstarted", "Write-Output 'test'", null);
  assert.equal((await call("/direct/commands/unstarted", other)).status, 404);
  assert.equal((await call("/browser-session", headers, "DELETE")).status, 200);
  assert.equal(availableGrant(db, run), undefined);
  assert.equal(claimCommand(db, bridge, true).command, null);
  assert.equal(getCommandResult(db, "unstarted").status, "rejected");
  assert.equal((await call("/personal/direct", headers, "POST", duration)).status, 401);

  assert.equal((await call("/personal/direct", other, "POST", duration)).status, 201);
  now += 10_000;
  const renewal = await call("/browser-session", other, "POST");
  assert.deepEqual(await renewal.json(), { active: true });
  now += 10_001;
  assert.equal((await (await call("/personal/direct", other)).json() as { grant: { active: boolean } }).grant.active, true);
  now += 10_000;
  assert.equal((await (await call("/personal/direct", other)).json() as { grant: { active: boolean } }).grant.active, false);
});

test("the worker authenticates bridge requests and binds each response to a fresh request", async (t) => {
  const db = new Db(":memory:");
  const server = await start(db);
  t.after(async () => { await server.close(); db.raw.close(); });
  const timestamp = Date.now();
  const nonce = randomBytes(16).toString("base64url");
  const payload = JSON.stringify({ platform: "windows", shell: "powershell", cwd: "C:\\work" });
  const tag = createHmac("sha256", bridgeToken)
    .update(`kick-bridge-v1 request\nhello\n${timestamp}\n${nonce}\n`).update(payload).digest("base64url");
  const auth = `KickBridge ${timestamp}.${nonce}.${tag}`;
  const call = (authorization: string, body = payload) => fetch(server.url + "/bridge/hello", {
    method: "POST", headers: { authorization, "content-type": "application/json" }, body,
  });
  assert.equal((await call("Bearer " + bridgeToken)).status, 401);
  assert.equal((await call(auth, payload + " ")).status, 401);
  const valid = await call(auth);
  assert.equal(valid.status, 200);
  const proof = createHmac("sha256", bridgeToken)
    .update(`kick-bridge-v1 response\nhello\n${timestamp}\n${nonce}\n200\n`).update(await valid.text()).digest("base64url");
  assert.equal(valid.headers.get("x-kick-bridge-proof"), proof);
  assert.equal((await call(auth)).status, 401);
});

test("native bridge finishes a real host command after expiry", {
  skip: !process.env.KICK_TEST_BRIDGE_BIN, timeout: 20_000,
}, async () => {
  let now = Date.now();
  const db = new Db(":memory:", () => now);
  const server = await start(db);
  const child = spawn(process.env.KICK_TEST_BRIDGE_BIN!, [], {
    stdio: "ignore",
    env: { ...process.env, KICK_BRIDGE_URL: server.url, KICK_BRIDGE_TOKEN: bridgeToken,
      KICK_WEB_PASSWORD: "must-not-reach-child-shell", OPENAI_API_KEY: "must-not-reach-child-shell" },
  });
  const closed = once(child, "close");
  closed.catch(() => {});
  try {
    const room = personalConversation(db);
    const browser = { id: randomUUID(), expiresAt: now + 60_000 };
    submit(db, room.id, { id: randomUUID(), text: "Host smoke test", mode: "steer" }, browser.id);
    const run = claimRun(db)!;
    await eventually(() => directStatus(db, room.id).online);
    const grant = newGrant(db, room.id, 10, browser);
    const script = process.platform === "win32"
      ? "Start-Sleep -Seconds 2; if ($env:KICK_WEB_PASSWORD -or $env:OPENAI_API_KEY) { exit 1 }; Write-Output 'kick-native-test'"
      : "sleep 2; test -z \"$KICK_WEB_PASSWORD$OPENAI_API_KEY\" && printf 'kick-native-test'";
    queueHostCommand(db, run, "native-running", script, null);
    queueHostCommand(db, run, "native-queued", script, null);
    await eventually(() => getCommandResult(db, "native-running").status === "running");
    now = grant.expires_at;
    tickDirect(db);
    assert.equal(getCommandResult(db, "native-queued").status, "rejected");
    await eventually(() => getCommandResult(db, "native-running").status === "completed");
    assert.match(JSON.stringify(getCommandResult(db, "native-running").result), /kick-native-test/);
  } finally {
    child.kill();
    await closed.catch(() => {});
    await server.close();
    db.raw.close();
  }
});
