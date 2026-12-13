import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import type { ModelMessage } from "ai";
import { Db } from "../src/database.ts";
import {
  addMessage, agentConversation, claimRun, createTeamAgent, history, personalConversation,
  react, recoverRuns, searchMessages, setRunState, snapshot, submit, takeGuidance,
} from "../src/chat.ts";
import { availableGrant, claimCommand, getCommandResult, hello, newGrant, queueHostCommand, reportCommand, tickDirect } from "../src/direct.ts";
import { explicitMemory, memoryContext, saveMemory, saveSkill } from "../src/knowledge.ts";
import { dispatchDue, getSchedule, newSchedule, scheduleHistory, setSchedule } from "../src/schedules.ts";
import { Runner } from "../src/runner.ts";
import type { ModelCall, ModelDriver } from "../src/model.ts";
import { VirtualClient } from "../src/tools.ts";

test("idempotent input and full-text history survive independent reads", () => {
  const db = new Db(":memory:");
  const room = personalConversation(db);
  const payload = { id: randomUUID(), text: "Investigate the quarterly report", mode: "steer" as const };
  const first = submit(db, room.id, payload);
  const second = submit(db, room.id, payload);
  assert.equal(first.runId, second.runId);
  assert.equal(second.duplicate, true);
  assert.equal(snapshot(db, room.id).messages.length, 1);
  assert.equal(searchMessages(db, "quarterly report").length, 1);
  db.raw.close();
});

test("explicit memories can be reused, edited, and removed", () => {
  const db = new Db(":memory:");
  const entry = explicitMemory(db, randomUUID(), "Remember that reports should start with a short summary.");
  assert.equal(entry?.text, "reports should start with a short summary.");
  assert.equal(memoryContext(db).length, 1);
  saveMemory(db, "Start with an executive summary.", { id: entry!.id });
  assert.equal(memoryContext(db)[0]?.text, "Start with an executive summary.");
  db.run("DELETE FROM memory WHERE id = ?", entry!.id);
  assert.deepEqual(memoryContext(db), []);
  db.raw.close();
});

test("seen receipts use first pickup time and wait for each steering message to be applied", t => {
  let now = 1000;
  const db = new Db(":memory:", () => now);
  t.after(() => db.raw.close());
  const room = personalConversation(db).id;
  const receipts = () => snapshot(db, room).messages.map(message => message.seen_at);
  submit(db, room, { id: randomUUID(), text: "Hello", mode: "steer" });
  assert.deepEqual(receipts(), [null]);
  now = 2000;
  const run = claimRun(db)!;
  assert.deepEqual(receipts(), [2000]);
  addMessage(db, run, "assistant", "question", "Which one?");
  setRunState(db, run, "waiting");
  submit(db, room, { id: randomUUID(), text: "The first", mode: "steer" });
  now = 3000;
  setRunState(db, run, "running");
  assert.deepEqual(receipts(), [2000, null, null]);
  now = 4000;
  takeGuidance(db, run);
  submit(db, room, { id: randomUUID(), text: "Also the second", mode: "steer" });
  assert.deepEqual(receipts(), [2000, null, 4000, null]);
  now = 5000;
  takeGuidance(db, run);
  setRunState(db, run, "completed");
  assert.deepEqual(receipts(), [2000, null, 4000, 5000]);
  assert.equal(snapshot(db, room).messages[1].created_at, 2000);
});

test("a queued follow-up is the current prompt after the earlier run finishes", () => {
  const db = new Db(":memory:");
  const room = personalConversation(db);
  submit(db, room.id, { id: randomUUID(), text: "First task", mode: "steer" });
  const first = claimRun(db)!;
  submit(db, room.id, { id: randomUUID(), text: "Second task", mode: "followup" });
  addMessage(db, first, "assistant", "result", "First result");
  setRunState(db, first, "completed");
  const next = claimRun(db)!;
  assert.deepEqual(history(db, next).map(({ text }) => text), ["First task", "First result", "Second task"]);
  db.raw.close();
});

test("steering supersedes unstarted tool calls and preserves separate assistant messages", async () => {
  const db = new Db(":memory:");
  const room = personalConversation(db);
  const skill = saveSkill(db, { name: "Report", markdown: "Use short summaries." });
  const first = submit(db, room.id, { id: randomUUID(), text: "Make a long report.", mode: "steer", skillId: skill.id });
  const run = claimRun(db)!;
  assert.equal(run.id, first.runId);
  let release: () => void = () => {};
  let reached: () => void = () => {};
  const entered = new Promise<void>((resolve) => { reached = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const writeInputs: unknown[] = [];
  const virtual = new class extends VirtualClient {
    override async execute(_run: unknown, input: unknown) {
      writeInputs.push(input);
      reached();
      await pending;
      return { result: true };
    }

    override async request() { return Response.json({ ok: true }); }
  }("http://unused", "");
  const calls: ModelCall[] = [
    { toolCallId: "ack", toolName: "send_message", input: { text: "I’ll inspect the files.", kind: "message" } },
    { toolCallId: "read", toolName: "virtual", input: { action: "read", path: "sample.txt" } },
    { toolCallId: "write-before-steer", toolName: "virtual", input: { action: "write", path: "old.txt", text: "Old" } },
  ];
  let turns = 0;
  const model: ModelDriver = async ({ system, messages }) => {
    turns++;
    assert.match(system, /Use short summaries/);
    if (turns === 1) {
      const assistant: ModelMessage = { role: "assistant", content: calls.map((call) => ({ ...call, type: "tool-call" })) };
      return { text: "", calls, messages: [assistant] };
    }
    assert.ok(messages.some((item) => item.role === "user" && item.content === "Make it brief."));
    return { text: "Here is the brief report.", calls: [], messages: [] };
  };
  const completion = new Runner(db, model, virtual).perform(run, new AbortController().signal);
  await Promise.race([entered, sleep(1000).then(() => { throw new Error("Virtual was not reached"); })]);
  submit(db, room.id, { id: randomUUID(), text: "Make it brief.", mode: "steer" });
  release();
  await completion;
  assert.equal(writeInputs.length, 1);
  const result = snapshot(db, room.id);
  assert.deepEqual(result.messages.map((item) => (item as { text: string }).text), [
    "Make a long report.", "I’ll inspect the files.", "Make it brief.", "Here is the brief report.",
  ]);
  assert.equal(db.get<{ status: string }>("SELECT status FROM runs WHERE id = ?", run.id)?.status, "completed");
  assert.ok(db.get("SELECT id FROM events WHERE type = 'steering.applied' AND run_id = ?", run.id));
  db.raw.close();
});

test("Kick can react as its whole reply and sees user feedback without triggering another turn", async t => {
  const db = new Db(":memory:");
  t.after(() => db.raw.close());
  const room = personalConversation(db).id;
  const input = (text: string) => submit(db, room, { id: randomUUID(), text, mode: "steer" });
  input("Acknowledge this with a check mark");
  let calls = 0;
  const runner = new Runner(db, async ({ system, tools }) => {
    calls++;
    assert.ok(tools.react_to_message);
    if (calls === 1) return {
      text: "This must stay hidden.", messages: [],
      calls: [{ toolName: "react_to_message", toolCallId: "check", input: { reaction: "✅", only: true } }],
    };
    assert.match(system, /"user_reaction":"👍"/);
    assert.match(system, /"agent_reaction":"✅"/);
    return { text: "Got it.", messages: [], calls: [] };
  }, new VirtualClient("http://unused", "", false));
  const run = claimRun(db)!;
  await runner.perform(run, AbortSignal.timeout(3000));
  const chat = snapshot(db, room);
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].agent_reaction, "✅");
  assert.equal(db.get<{ status: string }>("SELECT status FROM runs WHERE id = ?", run.id)?.status, "completed");
  react(db, room, chat.messages[0].seq, "user", "👍");
  runner.tick();
  assert.equal(calls, 1);
  assert.equal(snapshot(db, room).messages.length, 1);
  // Feedback on an older message still reaches the model outside the recent message window.
  for (let i = 0; i < 10; i++) {
    input("Later message " + i);
    setRunState(db, claimRun(db)!, "completed");
  }
  react(db, room, chat.messages[0].seq, "user", "👍");
  input("What feedback did I leave?");
  await runner.perform(claimRun(db)!, AbortSignal.timeout(3000));
  assert.equal(snapshot(db, room).messages.at(-1)?.text, "Got it.");
  assert.equal(calls, 2);
});

test("Kick sends distinct chat bubbles in order without repeating one as the final result", async () => {
  const db = new Db(":memory:");
  try {
    const room = personalConversation(db);
    submit(db, room.id, { id: randomUUID(), text: "what changed in the two drafts?", mode: "steer" });
    const run = claimRun(db)!;
    const virtual = new VirtualClient("http://unused", "", false);
    const bubbles = ["the first gets to the point faster.", "the second gives a bit more background."];
    const calls: ModelCall[] = bubbles.map((text, index) => ({
      toolCallId: `bubble-${index}`, toolName: "send_message", input: { kind: "message", text },
    }));
    const model: ModelDriver = async ({ system, messages, tools }) => {
      assert.match(system, /Default to lowercase in casual prose/);
      assert.match(system, /For a simple answer, return one plain final reply without calling tools/);
      assert.match(system, /Use send_message when you need to show a separate bubble before finishing/);
      assert.match(system, /The Virtual desktop is disconnected/);
      assert.match(system, /Direct requires a signed-in browser run/);
      assert.match(system, /unless a tool result confirms that exact action/);
      assert.match(tools.send_message.description, /one chat bubble/);
      assert.equal("virtual" in tools, false);
      assert.equal("web_search" in tools, true);
      if (messages.at(-1)?.role === "tool") {
        return { text: bubbles[0], calls: [], messages: [] };
      }
      return { text: "", calls, messages: [{ role: "assistant", content: calls.map((call) => ({ ...call, type: "tool-call" })) }] };
    };

    await new Runner(db, model, virtual).perform(run, new AbortController().signal);
    const sent = db.all<{ text: string }>("SELECT text FROM messages WHERE run_id = ? AND role = 'assistant' ORDER BY seq", run.id);
    assert.deepEqual(sent.map(({ text }) => text), bubbles);
    assert.equal(db.get<{ status: string }>("SELECT status FROM runs WHERE id = ?", run.id)?.status, "completed");
  } finally {
    db.raw.close();
  }
});

test("intentional silence completes without a bubble, while an empty model reply still fails", async t => {
  const db = new Db(":memory:");
  t.after(() => db.raw.close());
  const room = personalConversation(db).id;
  const virtual = new VirtualClient("http://unused", "", false);
  const perform = async (text: string, model: ModelDriver) => {
    submit(db, room, { id: randomUUID(), text, mode: "steer" });
    const run = claimRun(db)!;
    await new Runner(db, model, virtual).perform(run, AbortSignal.timeout(2000));
    return db.get<{ status: string; error: string | null }>("SELECT status, error FROM runs WHERE id = ?", run.id)!;
  };
  const silent = await perform("Please don't reply to this.", async ({ tools, system }) => {
    assert.ok(tools.stay_silent);
    assert.match(system, /stay_silent/);
    return { text: "Unwanted acknowledgement", messages: [], calls: [
      { toolCallId: "first", toolName: "send_message", input: { kind: "message", text: "okay" } },
      { toolCallId: "quiet", toolName: "stay_silent", input: {} },
    ] };
  });
  assert.equal(silent.status, "completed");
  assert.equal(silent.error, null);
  assert.equal(snapshot(db, room).messages.length, 1);
  const empty = await perform("Are you there?", async ({ messages }) => {
    assert.equal(messages.at(-1)?.content, "Are you there?");
    return { text: "", calls: [], messages: [] };
  });
  assert.equal(empty.status, "failed");
  assert.match(empty.error!, /empty response/);
});

test("new guidance supersedes an in-flight silence request", async t => {
  const db = new Db(":memory:");
  t.after(() => db.raw.close());
  const room = personalConversation(db).id;
  submit(db, room, { id: randomUUID(), text: "Don't reply", mode: "steer" });
  const run = claimRun(db)!;
  let step = 0;
  await new Runner(db, async ({ messages }) => {
    if (++step === 1) {
      submit(db, room, { id: randomUUID(), text: "Actually, reply now", mode: "steer" });
      return { text: "", calls: [{ toolCallId: "quiet", toolName: "stay_silent", input: {} }], messages: [] };
    }
    assert.match(String(messages.at(-1)?.content), /Actually, reply now/);
    return { text: "I'm here.", calls: [], messages: [] };
  }, new VirtualClient("http://unused", "", false)).perform(run, AbortSignal.timeout(2000));
  assert.equal(step, 2);
  assert.equal(db.get<{ text: string }>("SELECT text FROM messages WHERE role = 'assistant'")?.text, "I'm here.");
});

test("Kick sees Direct become available after a grant and a reply", async () => {
  const db = new Db(":memory:");
  try {
    const room = personalConversation(db);
    hello(db, { session: randomUUID(), platform: "windows", shell: "powershell.exe", cwd: "C:\\work" });
    const browser = { id: randomUUID(), expiresAt: db.clock() + 60_000 };
    submit(db, room.id, { id: randomUUID(), text: "check the actual computer", mode: "steer" }, browser.id);
    const run = claimRun(db)!;
    const model: ModelDriver = async ({ system, tools }) => {
      if ("direct_shell" in tools) {
        assert.match(system, /Direct is enabled for this run/);
        return { text: "i have Direct access now.", calls: [], messages: [] };
      }
      assert.match(system, /choose Direct and a duration in the web composer/);
      const call: ModelCall = {
        toolCallId: "access-request", toolName: "send_message",
        input: { kind: "question", text: "can you turn on Direct and tell me when it’s ready?" },
      };
      return { text: "", calls: [call], messages: [{ role: "assistant", content: [{ ...call, type: "tool-call" }] }] };
    };
    const stop = new AbortController();
    const completion = new Runner(db, model, new VirtualClient("http://unused", "", false)).perform(run, stop.signal);
    const status = () => db.get<{ status: string }>("SELECT status FROM runs WHERE id = ?", run.id)?.status;
    try {
      const deadline = Date.now() + 1000;
      while (status() === "running" && Date.now() < deadline) await sleep(10);
      assert.equal(status(), "waiting");
      newGrant(db, room.id, 10, browser);
      submit(db, room.id, { id: randomUUID(), text: "enabled", mode: "steer" }, browser.id);
      await completion;
      assert.equal(status(), "completed");
      assert.equal(db.get<{ text: string }>("SELECT text FROM messages ORDER BY seq DESC LIMIT 1")?.text, "i have Direct access now.");
    } finally {
      stop.abort();
      await completion;
    }
  } finally {
    db.raw.close();
  }
});

test("a scheduled occurrence creates one run and keeps local hour across daylight saving time", () => {
  let clock = Date.parse("2027-03-12T00:00:00Z");
  const db = new Db(":memory:", () => clock);
  const rule = newSchedule(db, {
    title: "Daily report", prompt: "Prepare report", cadence: "daily",
    date: "2027-03-13", time: "09:00", zone: "America/New_York",
  });
  assert.equal(rule.conversation_id, personalConversation(db).id);
  assert.equal(db.all("SELECT id FROM conversations").length, 1);
  assert.equal(rule.next_at, Date.parse("2027-03-13T14:00:00Z"));
  clock = rule.next_at!;
  dispatchDue(db);
  dispatchDue(db);
  assert.equal(scheduleHistory(db, rule.id).length, 1);
  assert.equal(getSchedule(db, rule.id).next_at, Date.parse("2027-03-14T13:00:00Z"));
  setSchedule(db, rule.id, "paused");
  clock = Date.parse("2027-03-14T14:00:00Z");
  dispatchDue(db);
  assert.equal(scheduleHistory(db, rule.id).length, 1);
  setSchedule(db, rule.id, "active");
  assert.equal((scheduleHistory(db, rule.id)[0] as { status: string }).status, "missed");
  db.raw.close();
});

test("a saved schedule, skill, and memory work together after reopening SQLite", async () => {
  const directory = mkdtempSync(resolve(".kick-test-"));
  const filename = join(directory, "state.db");
  let now = Date.parse("2027-01-03T08:00:00Z");
  let db = new Db(filename, () => now);
  try {
    saveMemory(db, "Reports start with a short summary.");
    const skill = saveSkill(db, { name: "Report", markdown: "List completed work." });
    const rule = newSchedule(db, {
      title: "Monday report", prompt: "Write this week's report", skillId: skill.id,
      cadence: "weekly", date: "2027-01-04", time: "09:00", zone: "UTC",
    });
    db.raw.close();
    db = new Db(filename, () => now);
    recoverRuns(db);
    dispatchDue(db, true);
    assert.deepEqual(scheduleHistory(db, rule.id), []);
    now = rule.next_at!;
    dispatchDue(db);
    dispatchDue(db);
    const run = claimRun(db)!;
    const virtual = new class extends VirtualClient {
      override async request() { return Response.json({ ok: true }); }
    }("http://unused", "");
    const provider: ModelDriver = async ({ system, tools }) => {
      assert.match(system, /Reports start with a short summary\./);
      assert.match(system, /List completed work\./);
      assert.equal("direct_shell" in tools, false);
      return { text: "Summary of completed work.", calls: [], messages: [] };
    };
    await new Runner(db, provider, virtual).perform(run, new AbortController().signal);
    const occurrences = scheduleHistory(db, rule.id) as { status: string }[];
    assert.deepEqual(occurrences.map((entry) => entry.status), ["completed"]);
    assert.equal(searchMessages(db, "completed work").length, 1);
  } finally {
    db.raw.close();
    for (const suffix of ["", "-shm", "-wal"]) rmSync(filename + suffix, { force: true });
    rmdirSync(directory);
  }
});

test("Direct expires at the launch boundary and keeps the result of a running command", () => {
  let clock = 0;
  const db = new Db(":memory:", () => clock);
  const room = personalConversation(db);
  const browser = { id: randomUUID(), expiresAt: 60_000 };
  submit(db, room.id, { id: randomUUID(), text: "Check my system", mode: "steer" }, browser.id);
  const run = claimRun(db)!;
  const session = randomUUID();
  hello(db, { session, platform: "windows", shell: "powershell.exe", cwd: "C:\\" });
  const grant = newGrant(db, room.id, 10 / 60, browser);
  queueHostCommand(db, run, "first", "Write-Output 'hello'", null);
  queueHostCommand(db, run, "second", "Write-Output 'queued'", null);
  clock = grant.expires_at - 200;
  const { command: first } = claimCommand(db, session, true);
  assert.equal(first?.id, "first");
  reportCommand(db, session, "first", "running");
  clock = grant.expires_at;
  tickDirect(db);
  assert.equal(claimCommand(db, session, true).command, null);
  assert.equal(getCommandResult(db, "second").status, "rejected");
  assert.throws(() => queueHostCommand(db, run, "late", "Write-Output 'late'", null), /fresh Direct grant/);
  assert.equal(availableGrant(db, { ...run, origin: "schedule" }), undefined);
  reportCommand(db, session, "first", "completed", { stdout: "hello", stderr: "", exitCode: 0 });
  assert.equal(getCommandResult(db, "first").status, "completed");
  db.raw.close();
});

test("each Team agent has exactly one chat and its own model memory", async () => {
  const db = new Db(":memory:");
  const personal = personalConversation(db);
  const team = createTeamAgent(db, "Research");
  const chat = agentConversation(db, team.id);
  assert.equal(chat.id, team.chat_id);
  assert.notEqual(chat.id, personal.id);
  assert.throws(() => db.run("INSERT INTO conversations VALUES (?, 'Duplicate', ?, ?)",
    randomUUID(), db.clock(), team.id), /UNIQUE constraint/);
  saveMemory(db, "A preference for Kick.");
  saveMemory(db, "A preference for Research.", { agentId: team.id });
  submit(db, personal.id, { id: randomUUID(), text: "A private Kick prompt.", mode: "steer" });
  const kickRun = claimRun(db)!;
  assert.equal(kickRun.conversation_id, personal.id);
  setRunState(db, kickRun, "completed");
  submit(db, chat.id, { id: randomUUID(), text: "Start research.", mode: "steer" });
  const virtual = new class extends VirtualClient {
    override async request() { return Response.json({ ok: true }); }
  }("http://unused", "");
  const run = claimRun(db)!;
  assert.equal(run.conversation_id, chat.id);
  let observed: Parameters<ModelDriver>[0] | undefined;
  const provider: ModelDriver = async (input) => {
    observed = input;
    return { text: "Research started.", calls: [], messages: [] };
  };
  await new Runner(db, provider, virtual).perform(run, new AbortController().signal);
  assert.match(observed?.system ?? "", /preference for Research/);
  assert.doesNotMatch(observed?.system ?? "", /preference for Kick/);
  assert.deepEqual(observed?.messages, [{ role: "user", content: "Start research." }]);
  assert.equal(db.all("SELECT id FROM conversations").length, 2);
  db.raw.close();
});

test("legacy chat history is consolidated under Kick without losing replies or memory", () => {
  const directory = mkdtempSync(resolve(".kick-test-"));
  const filename = join(directory, "state.db");
  let db = new Db(filename);
  try {
    const kick = personalConversation(db);
    const old = createTeamAgent(db, "Old Telegram chat");
    const first = submit(db, kick.id, { id: "legacy-first", text: "Web history", mode: "steer" });
    const webRun = db.get<NonNullable<ReturnType<typeof claimRun>>>("SELECT * FROM runs WHERE id = ?", first.runId)!;
    const second = submit(db, old.chat_id, { id: "legacy-second", text: "Telegram history", mode: "steer" });
    const telegramRun = db.get<NonNullable<ReturnType<typeof claimRun>>>("SELECT * FROM runs WHERE id = ?", second.runId)!;
    setRunState(db, webRun, "completed");
    const cursor = db.get<{ id: number }>("SELECT max(id) AS id FROM events")!.id;
    addMessage(db, telegramRun, "assistant", "result", "Undelivered reply");
    setRunState(db, telegramRun, "completed");
    saveMemory(db, "Legacy preference.");
    db.raw.exec(`DROP INDEX conversations_one_per_agent;
      DROP INDEX memory_agent;
      DROP TRIGGER conversations_require_agent;
      DROP TRIGGER conversations_keep_agent;
      DROP TRIGGER memory_require_agent;
      DROP TRIGGER memory_keep_agent;
      ALTER TABLE conversations DROP COLUMN agent_id;
      ALTER TABLE memory DROP COLUMN agent_id;
      ALTER TABLE messages DROP COLUMN author_agent_id;
      CREATE TABLE telegram_rooms (
        bot TEXT, chat INTEGER, thread INTEGER, conversation_id TEXT REFERENCES conversations(id),
        cursor INTEGER, delivered_parts INTEGER
      );`);
    db.run("DELETE FROM agents WHERE id = ?", old.id);
    db.run("INSERT INTO telegram_rooms VALUES ('123', 42, 0, ?, ?, 0)", old.chat_id, cursor);
    db.raw.close();

    db = new Db(filename);
    assert.equal(personalConversation(db).id, kick.id);
    assert.equal(db.all("SELECT id FROM conversations").length, 1);
    const historyFromOldPath = snapshot(db, old.chat_id);
    assert.equal(historyFromOldPath.conversation.id, kick.id);
    assert.deepEqual((historyFromOldPath.messages as { text: string }[]).map((message) => message.text),
      ["Web history", "Telegram history", "Undelivered reply"]);
    assert.deepEqual(memoryContext(db).map(({ text }) => text), ["Legacy preference."]);
    assert.equal(db.get<{ run_id: string }>("SELECT run_id FROM telegram_run_routes")?.run_id, second.runId);
  } finally {
    if (db.raw.isOpen) db.raw.close();
    for (const suffix of ["", "-shm", "-wal"]) rmSync(filename + suffix, { force: true });
    rmdirSync(directory);
  }
});
