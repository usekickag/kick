import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { agentConversation, claimRun, createTeamAgent, personalConversation, recoverRuns, snapshot, submit } from "../src/chat.ts";
import { Db } from "../src/database.ts";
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
