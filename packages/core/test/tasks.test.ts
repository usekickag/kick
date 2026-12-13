import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { agentConversation, claimRun, createTeamAgent, personalConversation, recoverRuns, setRunState, snapshot, submit } from "../src/chat.ts";
import { Db } from "../src/database.ts";
import { saveMemory } from "../src/knowledge.ts";
import type { ModelDriver } from "../src/model.ts";
import { Runner } from "../src/runner.ts";
import { dispatchDue, editSchedule, finishTask, getSchedule, newSchedule, scheduleHistory, setSchedule } from "../src/schedules.ts";
import { manage } from "../src/tasks.ts";
import { definitions, executeTool, VirtualClient } from "../src/tools.ts";

const start = Date.parse("2027-01-01T10:00:00Z");
const monitor = { title: "Stock", prompt: "Check stock", cadence: "interval", mode: "watch", everyMinutes: 5 } as const;
const virtual = new VirtualClient("http://unused", "", false);
const signal = () => AbortSignal.timeout(3000);
const tool = (toolName: string, input: unknown) => {
  const call = { toolName, toolCallId: randomUUID(), input };
  return { text: "", calls: [call], messages: [{ role: "assistant" as const, content: [{ type: "tool-call" as const, ...call }] }] };
};

async function tick(runner: Runner) {
  runner.tick();
  for (let i = 0; runner.active.size && i < 100; i++) await sleep(5);
  assert.equal(runner.active.size, 0);
}

test("heartbeat opts in through chat, uses local context, and remembers an alert across quiet beats", async t => {
  let now = start;
  const db = new Db(":memory:", () => now);
  t.after(() => db.raw.close());
  const room = personalConversation(db).id;
  const other = createTeamAgent(db, "Scout");
  saveMemory(db, "Train trip on Friday");
  saveMemory(db, "Other agent memory", { agentId: other.id });
  newSchedule(db, { ...monitor, title: "Other agent watch", agentId: other.id, afterMinutes: 1440 });
  newSchedule(db, { ...monitor, title: "Daily price check", afterMinutes: 1440 });
  let beats = 0;
  const runner = new Runner(db, async ({ messages, tools, system }) => {
    if (tools.manage_task) {
      assert.match(system, /Heartbeat is opt-in/);
      if (messages.at(-1)?.role === "tool") return { text: "On.", messages: [], calls: [] };
      return tool("manage_task", { action: "create", mode: "heartbeat" });
    }
    beats++;
    assert.deepEqual(Object.keys(tools).sort(), ["task_result", "web_search"]);
    assert.match(system, /autonomous heartbeat/);
    assert.match(system, /Train trip on Friday/);
    const data = String(messages[0].content);
    assert.match(data, /Daily price check/);
    assert.match(data, /Enable my heartbeat/);
    assert.doesNotMatch(system + data, /Other agent/);
    if (beats === 2) {
      assert.match(data, /checked platform/);
      return tool("task_result", { outcome: "quiet", checkpoint: "nothing else", changeKey: "unrelated" });
    }
    return tool("task_result", {
      outcome: "update", message: "Platform 5.", checkpoint: "checked platform", changeKey: "platform-5",
    });
  }, virtual);
  await tick(runner);
  assert.equal(beats, 0);
  assert.equal(db.get("SELECT 1 FROM schedules WHERE mode='heartbeat'"), undefined);
  submit(db, room, { id: randomUUID(), mode: "steer", text: "Enable my heartbeat" });
  await tick(runner);
  const id = db.get<{ id: string }>("SELECT id FROM schedules WHERE mode='heartbeat'")!.id;
  const task = getSchedule(db, id);
  assert.equal(task.interval_minutes, 30);
  assert.equal(task.notify, "changes");
  assert.equal(task.next_at, now + 30 * 60_000);
  for (let i = 0; i < 3; i++) {
    now += 30 * 60_000;
    await tick(runner);
  }
  assert.equal(beats, 3);
  assert.equal(getSchedule(db, id).failures, 0);
  assert.equal(getSchedule(db, id).last_key, "platform-5");
  assert.equal(scheduleHistory(db, id).length, 3);
  assert.deepEqual(snapshot(db, room).messages.map(m => m.text), ["Enable my heartbeat", "On.", "Platform 5."]);
});

test("heartbeat allows two public lookups then requires a quiet decision or update", async t => {
  const db = new Db(":memory:", () => start);
  t.after(() => db.raw.close());
  const job = newSchedule(db, { ...monitor, mode: "heartbeat", afterMinutes: 0 });
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    new Response('<div class="no-results">No results found</div>'));
  let calls = 0;
  const runner = new Runner(db, async ({ tools }) => {
    calls++;
    if (calls < 3) return tool("web_search", { query: "heartbeat fixture " + calls });
    assert.deepEqual(Object.keys(tools), ["task_result"]);
    return tool("task_result", { outcome: "quiet", checkpoint: "No new facts." });
  }, virtual);
  await tick(runner);
  assert.equal(fetchMock.mock.callCount(), 2);
  assert.equal(calls, 3);
  assert.equal(getSchedule(db, job.id).checkpoint, "No new facts.");
  assert.equal(snapshot(db, job.conversation_id).messages.length, 0);
});

test("Virtual is a per-heartbeat opt-in and revoking it blocks the next tool call", async t => {
  let now = start;
  const db = new Db(":memory:", () => now);
  t.after(() => db.raw.close());
  const room = personalConversation(db).id;
  submit(db, room, { id: randomUUID(), mode: "steer", text: "Enable my heartbeat" });
  const manual = claimRun(db)!;
  const created = manage(db, manual, { action: "create", mode: "heartbeat" }) as { id: string; allowVirtual: boolean };
  assert.equal(created.allowVirtual, false);
  const id = created.id;
  manage(db, manual, { action: "pause", id });
  manage(db, manual, { action: "update", id, allowVirtual: true });
  assert.equal(getSchedule(db, id).status, "paused");
  assert.equal(getSchedule(db, id).heartbeat_virtual, 1);
  manage(db, manual, { action: "resume", id });
  setRunState(db, manual, "completed");
  now += 30 * 60_000;
  dispatchDue(db);
  const beat = claimRun(db)!;
  const client = new VirtualClient("http://unused", "");
  const calls = t.mock.method(client, "execute", async () => ["fixture"]);
  const check = () => executeTool({ db, run: beat, virtual: client, signal: signal(), name: "virtual",
    input: { action: "list" }, id: "sample", publish() {} });
  assert.equal(definitions(db, beat, false).virtual, undefined);
  assert.ok(definitions(db, beat).virtual);
  assert.equal(definitions(db, beat).direct_shell, undefined);
  assert.deepEqual((await check()).value, ["fixture"]);
  editSchedule(db, id, { allowVirtual: false });
  assert.equal(definitions(db, beat).virtual, undefined);
  await assert.rejects(check(), /cannot access Virtual/);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(getSchedule(db, id).status, "active");
  assert.equal(getSchedule(db, id).heartbeat_virtual, 0);
  assert.equal(db.get<{ stop_requested: number }>("SELECT stop_requested FROM runs WHERE id = ?", beat.id)?.stop_requested, 1);
  assert.throws(() => newSchedule(db, { ...monitor, allowVirtual: true }), /only configurable for a heartbeat/);
});

test("heartbeat defers to chat, honors pause and cancellation, and denies computer access by default", async t => {
  let now = start;
  const db = new Db(":memory:", () => now);
  t.after(() => db.raw.close());
  const input = { ...monitor, mode: "heartbeat", afterMinutes: 0 } as const;
  const job = newSchedule(db, input);
  const room = job.conversation_id;
  const send = () => submit(db, room, { id: randomUUID(), mode: "steer", text: "hello" });
  send();
  const manual = claimRun(db)!;
  dispatchDue(db);
  assert.equal(scheduleHistory(db, job.id).length, 0);
  assert.equal(getSchedule(db, job.id).next_at, now + 60_000);
  manage(db, manual, { action: "pause", id: job.id });
  assert.throws(() => newSchedule(db, input), /already has a heartbeat/);
  assert.throws(() => editSchedule(db, job.id, { mode: "goal" }), /separate task/);
  assert.throws(() => editSchedule(db, job.id, { notify: "always" }), /only on changes/);
  now += 60_000;
  dispatchDue(db);
  assert.equal(claimRun(db), undefined);
  manage(db, manual, { action: "resume", id: job.id, everyMinutes: 15 });
  assert.equal(getSchedule(db, job.id).interval_minutes, 15);
  setRunState(db, manual, "completed");
  now += 15 * 60_000;
  dispatchDue(db);
  const beat = claimRun(db)!;
  assert.deepEqual(Object.keys(definitions(db, beat, true)).sort(), ["task_result", "web_search"]);
  for (const name of ["virtual", "direct_shell", "manage_task", "send_message"]) {
    await assert.rejects(executeTool({ db, run: beat, virtual, signal: signal(), name,
      input: { action: "read", path: "notes" }, id: "sample", publish() {} }), /unavailable|cannot access/);
  }
  send();
  const returned = claimRun(db)!;
  setRunState(db, returned, "completed");
  now += 90_000;
  finishTask(db, beat, { outcome: "update", checkpoint: "late", changeKey: "late", message: "Stale" });
  assert.equal(getSchedule(db, job.id).last_key, null);
  assert.deepEqual(snapshot(db, room).messages.map(m => m.text), ["hello", "hello"]);
  send();
  manage(db, claimRun(db)!, { action: "cancel", id: job.id });
  assert.equal(getSchedule(db, job.id).status, "canceled");
  assert.ok(newSchedule(db, input).id);
});

test("chat-created monitoring runs without a browser, coalesces downtime and suppresses duplicate alerts", async t => {
  let now = start;
  const dir = mkdtempSync(join(tmpdir(), "kick-loop-"));
  const filename = join(dir, "test.db");
  let db = new Db(filename, () => now);
  t.after(() => {
    db.raw.close();
    for (const suffix of ["", "-shm", "-wal"]) rmSync(filename + suffix, { force: true });
    rmdirSync(dir);
  });
  const room = personalConversation(db).id;
  submit(db, room, { id: randomUUID(), mode: "steer", text: "Check stock every five minutes and alert on changes" });
  let checks = 0;
  const model: ModelDriver = async ({ tools, messages, system }) => {
    if (tools.manage_task) {
      if (messages.at(-1)?.role === "tool") return { text: "Monitoring.", messages: [], calls: [] };
      return tool("manage_task", { action: "create", ...monitor, maxRuns: 3 });
    }
    assert.ok(tools.task_result);
    assert.equal(tools.direct_shell, undefined);
    assert.equal(tools.send_message, undefined);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].content, monitor.prompt);
    checks++;
    if (checks === 1) return tool("task_result", { outcome: "quiet", checkpoint: "None available", changeKey: "out" });
    if (checks === 2) assert.match(system, /None available/);
    return tool("task_result", { outcome: "update", checkpoint: "Available", changeKey: "in", message: "Back in stock!" });
  };
  let runner = new Runner(db, model, virtual);
  await tick(runner);
  const id = db.get<{ id: string }>("SELECT id FROM schedules")!.id;
  now += 300_000;
  await tick(runner);
  assert.equal(getSchedule(db, id).checkpoint, "None available");
  assert.equal(snapshot(db, room).messages.length, 2);
  db.raw.close();
  now += 60 * 60_000;
  db = new Db(filename, () => now);
  recoverRuns(db);
  runner = new Runner(db, model, virtual);
  await tick(runner);
  await tick(runner);
  assert.equal(checks, 2);
  assert.equal(getSchedule(db, id).next_at, now + 300_000);
  now += 300_000;
  await tick(runner);
  assert.equal(getSchedule(db, id).status, "finished");
  assert.equal(scheduleHistory(db, id).length, 3);
  assert.deepEqual(db.all<{ text: string }>("SELECT text FROM messages WHERE role='assistant' ORDER BY seq")
    .map(row => row.text), ["Monitoring.", "Back in stock!"]);
});

test("a goal saves checkpoints, asks once when blocked, and resumes to completion", async t => {
  let now = start;
  const db = new Db(":memory:", () => now);
  t.after(() => db.raw.close());
  const job = newSchedule(db, { ...monitor, mode: "goal", afterMinutes: 0, notify: "completion" });
  let step = 0;
  const runner = new Runner(db, async ({ system }) => {
    step++;
    if (step === 1) return tool("task_result", { outcome: "update", checkpoint: "First pass", message: "Progress" });
    if (step === 2) {
      assert.match(system, /First pass/);
      return tool("task_result", { outcome: "blocked", checkpoint: "Needs a city", message: "Which city?" });
    }
    assert.match(system, /Needs a city/);
    return tool("task_result", { outcome: "complete", checkpoint: "Done", message: "Finished." });
  }, virtual);
  await tick(runner);
  assert.equal(snapshot(db, job.conversation_id).messages.length, 0);
  now += 300_000;
  await tick(runner);
  assert.equal(getSchedule(db, job.id).status, "paused");
  now += 900_000;
  await tick(runner);
  assert.equal(step, 2);
  const resumed = editSchedule(db, job.id, { status: "active", prompt: "Check stock in London" });
  now = resumed.next_at! + 500;
  await tick(runner);
  assert.equal(getSchedule(db, job.id).status, "finished");
  assert.deepEqual(db.all<{ text: string }>("SELECT text FROM messages ORDER BY seq").map(m => m.text), ["Which city?", "Finished."]);
});

test("loops stay separate from chat steering and cannot schedule other jobs or control the host", async t => {
  let now = start;
  const db = new Db(":memory:", () => now);
  t.after(() => db.raw.close());
  const job = newSchedule(db, { ...monitor, afterMinutes: 0 });
  dispatchDue(db);
  const background = claimRun(db)!;
  const tools = definitions(db, background);
  assert.ok(!("direct_shell" in tools) && !("manage_task" in tools));
  assert.throws(() => manage(db, background, { action: "create", ...monitor }), /cannot manage/);
  await assert.rejects(executeTool({ db, run: background, virtual, signal: signal(), name: "virtual",
    input: { action: "shell", script: "pwd" }, id: "sample", publish() {} }), /only inspect/);
  now += 900_000;
  dispatchDue(db);
  assert.equal(scheduleHistory(db, job.id).length, 1);
  const incoming = submit(db, job.conversation_id, { id: randomUUID(), mode: "steer", text: "Pause the stock check" });
  const live = claimRun(db)!;
  assert.equal(live.id, incoming.runId);
  assert.equal(live.origin, "manual");
  assert.equal((manage(db, live, { action: "list" }) as unknown[]).length, 1);
  manage(db, live, { action: "pause", id: job.id });
  finishTask(db, background, { outcome: "update", message: "Stale", checkpoint: "stale" });
  assert.equal(snapshot(db, job.conversation_id).messages.length, 1);
  const agent = createTeamAgent(db, "Scout");
  submit(db, agentConversation(db, agent.id).id, { id: randomUUID(), text: "list", mode: "steer" });
  const other = claimRun(db)!;
  assert.deepEqual(manage(db, other, { action: "list" }), []);
  assert.throws(() => manage(db, other, { action: "cancel", id: job.id }), /not found/);
  setSchedule(db, job.id, "canceled");
  assert.throws(() => setSchedule(db, job.id, "active"), /ended/);
});

test("weekday loops skip weekends, deadlines stop work and interruptions require review", t => {
  let now = start;
  const db = new Db(":memory:", () => now);
  t.after(() => db.raw.close());
  const job = newSchedule(db, { title: "Weekday", prompt: "Check", cadence: "weekdays", time: "09:00", zone: "UTC" });
  assert.equal(job.next_at, Date.parse("2027-01-04T09:00:00Z"));
  const limited = newSchedule(db, { ...monitor, until: new Date(now + 600_000).toISOString() });
  now += 900_000;
  dispatchDue(db);
  assert.equal(getSchedule(db, limited.id).status, "finished");
  assert.equal(claimRun(db), undefined);
  now = job.next_at!;
  dispatchDue(db);
  assert.equal(claimRun(db)?.origin, "schedule");
  recoverRuns(db);
  assert.equal(getSchedule(db, job.id).status, "paused");
  assert.equal((scheduleHistory(db, job.id)[0] as { status: string }).status, "interrupted");
  assert.match(db.get<{ text: string }>("SELECT text FROM messages")!.text, /paused when Kick restarted/);
});

test("a one-time reminder recovers once after downtime and keeps its date when edited", async t => {
  let now = start;
  const db = new Db(":memory:", () => now);
  t.after(() => db.raw.close());
  const room = personalConversation(db).id;
  submit(db, room, { id: randomUUID(), text: "Remind me on Tuesday", mode: "steer" });
  const runner = new Runner(db, async ({ messages, tools }) => {
    if (tools.task_result) return tool("task_result", { outcome: "complete", checkpoint: "Sent", message: "Reminder!" });
    if (messages.at(-1)?.role === "tool") return { text: "Scheduled", calls: [], messages: [] };
    return tool("manage_task", { action: "create", title: "Test", prompt: "Remind me",
      cadence: "once", date: "2027-01-05", time: "14:00", zone: "UTC" });
  }, virtual);
  await tick(runner);
  const id = db.get<{ id: string }>("SELECT id FROM schedules")!.id;
  assert.equal(editSchedule(db, id, { time: "15:00" }).next_at, Date.parse("2027-01-05T15:00:00Z"));
  now = Date.parse("2027-01-05T16:00:00Z");
  await tick(new Runner(db, runner.model, virtual));
  await tick(new Runner(db, runner.model, virtual));
  assert.equal(getSchedule(db, id).status, "finished");
  assert.equal(scheduleHistory(db, id).length, 1);
  assert.equal(snapshot(db, room).messages.length, 3);
});

test("repeated provider errors pause a monitor with one notice, and queued checks respect deadlines", async t => {
  let now = start;
  const db = new Db(":memory:", () => now);
  t.after(() => db.raw.close());
  const job = newSchedule(db, monitor);
  let calls = 0;
  const runner = new Runner(db, async () => { calls++; throw new Error("private provider details"); }, virtual);
  for (let i = 0; i < 4; i++) {
    now += 300_000;
    await tick(runner);
  }
  assert.equal(calls, 3);
  assert.equal(getSchedule(db, job.id).status, "paused");
  const messages = snapshot(db, job.conversation_id).messages;
  assert.equal(messages.length, 1);
  assert.doesNotMatch(JSON.stringify(messages), /private provider details/);
  const job2 = newSchedule(db, { ...monitor, afterMinutes: 0, until: new Date(now + 1000).toISOString() });
  dispatchDue(db);
  now += 2000;
  await tick(runner);
  assert.equal(getSchedule(db, job2.id).status, "finished");
  assert.equal(calls, 3);
});
