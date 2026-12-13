import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { addMessage, claimRun, personalConversation, setRunState, snapshot, submit } from "../src/chat.ts";
import { Db } from "../src/database.ts";
import { availableGrant, claimCommand, getCommandResult, hello, newGrant, queueHostCommand } from "../src/direct.ts";
import { saveMemory } from "../src/knowledge.ts";
import type { ModelDriver } from "../src/model.ts";
import { Runner } from "../src/runner.ts";
import { dispatchDue, finishTask, newSchedule } from "../src/schedules.ts";
import { TelegramChannel } from "../src/telegram.ts";
import type { TelegramApi } from "../src/telegram-api.ts";
import { VirtualClient } from "../src/tools.ts";

type Call = { method: string; fields: Record<string, unknown> };
const owner = 42;
const privateChat = { id: owner, type: "private" };
const preferences = "Use metric units and always include a violet example.";

function fixture(model: ModelDriver, clock = Date.now) {
  const db = new Db(":memory:", clock);
  const calls: Call[] = [];
  const api: TelegramApi = {
    async call<T>(method: string, body: object) {
      calls.push({ method, fields: body as Record<string, unknown> });
      if (method === "sendMessage") return { message_id: 1000 + calls.length } as T;
      return true as T;
    },
  };
  const channel = new TelegramChannel(db, model, { token: "123:fixture", owner }, api);
  return { db, calls, channel };
}

test("Telegram watches only send changes to the requesting thread", async t => {
  let now = Date.now();
  const { db, calls, channel } = fixture(async () => ({ text: "", calls: [], messages: [] }), () => now);
  t.after(() => db.raw.close());
  await channel.handle({ update_id: 1, message: {
    chat: privateChat, from: { id: owner }, message_thread_id: 17, message_id: 12, text: "Check hourly",
  } });
  const source = claimRun(db)!;
  newSchedule(db, { title: "Check", prompt: "Check stock", cadence: "interval", everyMinutes: 60, mode: "watch" }, source);
  setRunState(db, source, "completed");
  now += 3_600_000;
  dispatchDue(db);
  finishTask(db, claimRun(db)!, { outcome: "quiet", checkpoint: "None" });
  await channel.flush();
  assert.equal(calls.length, 0);
  now += 3_600_000;
  dispatchDue(db);
  finishTask(db, claimRun(db)!, { outcome: "update", checkpoint: "Available", message: "Back in stock!" });
  await channel.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fields.message_thread_id, 17);
  assert.equal(calls[0].fields.chat_id, owner);
  assert.match(JSON.stringify(calls[0].fields), /Back in stock!/);
});

async function drain(channel: TelegramChannel, count: number) {
  for (let attempt = 0; attempt < 50; attempt++) {
    channel.inline.tick();
    const sent = channel.db.get<{ total: number }>("SELECT COUNT(*) AS total FROM telegram_inline WHERE status = 'sent'");
    if (sent?.total === count) return;
    await sleep(5);
  }
  assert.fail("Inline responses did not finish");
}

test("latest Telegram settings enable the inline menu and only a selected result reaches the model", async () => {
  const contexts: Parameters<ModelDriver>[0][] = [];
  const { db, calls, channel } = fixture(async (input) => {
    contexts.push(input);
    return { text: "A useful answer.", calls: [], messages: [] };
  });
  saveMemory(db, preferences);
  await channel.configure();
  assert.deepEqual(calls[0], {
    method: "setMySettings",
    fields: { supports_inline_queries: true, inline_query_placeholder: "Ask Kick", inline_feedback_share_denominator: 1 },
  });
  const query = "What is a meter?";
  await channel.handle({ update_id: 1, inline_query: { id: "menu", from: { id: owner }, query } });
  const menu = calls[1].fields;
  assert.equal(menu.is_personal, true);
  assert.equal(menu.cache_time, 0);
  const options = menu.results as { id: string; title: string; input_message_content: object; reply_markup: object }[];
  assert.deepEqual(options.map((item) => item.title), ["Unpersonalized"]);
  assert.doesNotMatch(JSON.stringify(options), /violet/);
  assert.equal(contexts.length, 0);

  await channel.handle({ update_id: 2, inline_query: { id: "stranger", from: { id: 8 }, query } });
  assert.deepEqual(calls.at(-1)?.fields.results, []);
  await channel.handle({
    update_id: 3,
    chosen_inline_result: { inline_message_id: "unauthorized", from: { id: 8 }, query, result_id: options[0].id },
  });
  await channel.handle({
    update_id: 4,
    chosen_inline_result: { inline_message_id: "mismatched", from: { id: owner }, query: "changed", result_id: options[0].id },
  });
  const legacySignature = createHmac("sha256", channel.inline.secret)
    .update(JSON.stringify([owner, "personalized", query])).digest("base64url");
  await channel.handle({
    update_id: 5, chosen_inline_result: {
      inline_message_id: "legacy", from: { id: owner }, query, result_id: "p." + legacySignature,
    },
  });
  assert.equal(db.all("SELECT * FROM telegram_inline").length, 0);

  const event = { update_id: 6, chosen_inline_result: {
    inline_message_id: "sent", from: { id: owner }, query, result_id: options[0].id,
  } };
  await channel.handle(event);
  await channel.handle(event);
  db.run("INSERT INTO telegram_inline VALUES (?, 'pending-legacy', 'personalized', ?, 'ready', ?, 0)",
    channel.bot, query, preferences);
  channel.inline.recover();
  await drain(channel, 2);
  assert.equal(contexts.length, 1);
  assert.doesNotMatch(contexts[0].system, /violet|Saved memory|Default to lowercase/);
  assert.deepEqual(contexts[0].messages, [{ role: "user", content: query }]);
  assert.deepEqual(contexts[0].tools, {});
  assert.deepEqual(calls.filter((call) => call.method === "editMessageText").map((call) => call.fields.inline_message_id),
    ["pending-legacy", "sent"]);
  assert.doesNotMatch(JSON.stringify(calls), /violet/);
  assert.deepEqual(db.all<{ query: string; answer: string | null }>("SELECT query, answer FROM telegram_inline ORDER BY message_id")
    .map((row) => ({ ...row })), [{ query: "", answer: null }, { query: "", answer: null }]);
  db.raw.close();
});

test("only the owner can cancel an inline answer and cancellation survives delivery", async () => {
  let started = 0;
  const { db, calls, channel } = fixture(async ({ signal }) => {
    started++;
    await sleep(5000, undefined, { signal });
    throw new Error("cancel did not abort generation");
  });
  const query = "What is a meter?";
  await channel.handle({
    update_id: 1,
    chosen_inline_result: {
      inline_message_id: "sent", from: { id: owner }, query, result_id: channel.inline.resultId(query),
    },
  });
  channel.inline.tick();
  assert.equal(started, 1);
  const callback = { id: "cancel", data: "kick:inline:cancel", inline_message_id: "sent" };
  await channel.handle({ update_id: 2, callback_query: { ...callback, from: { id: 8 } } });
  assert.equal(db.get<{ status: string }>("SELECT status FROM telegram_inline")?.status, "running");
  await channel.handle({ update_id: 3, callback_query: { ...callback, from: { id: owner } } });
  await drain(channel, 1);
  assert.deepEqual(calls.at(-1)?.fields.rich_message, { markdown: "Canceled.", skip_entity_detection: true });
  assert.deepEqual(calls.at(-1)?.fields.reply_markup, { inline_keyboard: [] });
  db.raw.close();
});

test("Telegram private topics route Kick steering, rich replies, and draft stop events", async () => {
  let now = 100;
  const { db, calls, channel } = fixture(async () => ({ text: "", calls: [], messages: [] }), () => now);
  const input = {
    update_id: 1,
    message: { chat: privateChat, from: { id: owner }, message_thread_id: 17, message_id: 88, text: "Start a report." },
  };
  await channel.handle({ ...input, message: { ...input.message, chat: { id: -10, type: "group" } } });
  assert.equal(db.all("SELECT * FROM messages").length, 0);
  await channel.handle(input);
  await channel.handle(input);
  const run = claimRun(db)!;
  await channel.handle({ ...input, message: { ...input.message, message_id: 89, text: "Make it brief." } });
  assert.equal(snapshot(db, run.conversation_id).messages.length, 2);
  assert.equal(db.get<{ kind: string }>("SELECT kind FROM messages WHERE pending = 1")?.kind, "steer");

  const draft = channel.draftFor(run)!;
  draft("Draft");
  await channel.flush();
  const sent = calls[0];
  assert.equal(sent.method, "sendMessageDraft");
  assert.equal(sent.fields.can_stop, true);
  assert.equal(sent.fields.message_thread_id, 17);
  const stop = { chat: privateChat, message_thread_id: 17, draft_id: sent.fields.draft_id as number };
  await channel.handle({ update_id: 3, stopped_message_generation: { ...stop, message_thread_id: 18 } });
  assert.equal(db.get<{ stop_requested: number }>("SELECT stop_requested FROM runs")?.stop_requested, 0);
  await channel.handle({ update_id: 4, stopped_message_generation: stop });
  assert.equal(db.get<{ stop_requested: number }>("SELECT stop_requested FROM runs")?.stop_requested, 1);

  draft("");
  addMessage(db, run, "assistant", "result", "A **formatted** report.");
  now += 1100;
  await channel.flush();
  await channel.flush();
  assert.deepEqual(calls.slice(1).map((call) => call.method), ["sendRichMessage"]);
  assert.equal(calls[1].fields.message_thread_id, 17);
  assert.deepEqual(calls[1].fields.rich_message, { markdown: "A **formatted** report.", skip_entity_detection: true });
  db.raw.close();
});

test("a request for silence covers the next message across web and Telegram exactly once", async t => {
  let modelCalls = 0;
  const model: ModelDriver = async ({ messages }) => {
    modelCalls++;
    await channel.flush();
    if (modelCalls === 1) return {
      text: "", messages: [], calls: [{ toolCallId: "quiet", toolName: "stay_silent", input: { includeNext: true } }],
    };
    assert.equal(messages.at(-1)?.content, "Now answer normally");
    return { text: "Ready.", messages: [], calls: [] };
  };
  const { db, calls, channel } = fixture(model);
  t.after(() => db.raw.close());
  const room = personalConversation(db).id;
  const telegram = (id: number, text: string) => channel.handle({
    update_id: id, message: { chat: privateChat, from: { id: owner }, message_id: id, text },
  });
  const runTurn = async () => {
    const run = claimRun(db)!;
    await new Runner(db, model, new VirtualClient("http://unused", "", false), channel.draftFor.bind(channel))
      .perform(run, AbortSignal.timeout(2000));
    assert.equal(db.get<{ status: string }>("SELECT status FROM runs WHERE id = ?", run.id)?.status, "completed");
    await channel.flush();
  };
  await telegram(1, "I'll send a message. Stay silent on it.");
  await runTurn();
  submit(db, room, { id: randomUUID(), text: "This is the message", mode: "steer" });
  await runTurn();
  assert.equal(modelCalls, 1);
  assert.equal(snapshot(db, room).messages.length, 2);
  assert.equal(calls.length, 0);
  await telegram(2, "Now answer normally");
  await runTurn();
  assert.equal(modelCalls, 2);
  assert.deepEqual(calls.map(call => call.method), ["sendRichMessage"]);
});

test("Telegram steers the active browser run and delivers only replies after its first message", async () => {
  const { db, calls, channel } = fixture(async () => ({ text: "", calls: [], messages: [] }));
  const chat = personalConversation(db);
  const web = submit(db, chat.id, { id: "web-message", text: "Make a report.", mode: "steer" }, randomUUID());
  const run = claimRun(db)!;
  assert.equal(run.id, web.runId);
  addMessage(db, run, "assistant", "progress", "Web update.");
  await channel.handle({
    update_id: 1,
    message: { chat: privateChat, from: { id: owner }, message_id: 111, text: "Use bullet points." },
  });
  await channel.handle({
    update_id: 2,
    message: { chat: privateChat, from: { id: owner }, message_thread_id: 8, message_id: 112, text: "Keep it concise." },
  });
  addMessage(db, run, "assistant", "result", "Shared result.");
  await channel.flush();
  assert.equal(db.all("SELECT id FROM conversations").length, 1);
  const transcript = snapshot(db, chat.id).messages as { run_id: string; text: string }[];
  assert.deepEqual(transcript.map((item) => item.text),
    ["Make a report.", "Web update.", "Use bullet points.", "Keep it concise.", "Shared result."]);
  assert.ok(transcript.every((item) => item.run_id === web.runId));
  assert.deepEqual(calls, [{
    method: "sendRichMessage",
    fields: { chat_id: owner, rich_message: { markdown: "Shared result.", skip_entity_detection: true } },
  }]);
  db.raw.close();
});

test("Telegram confirms steering before revoking Direct on the shared browser run", async (t) => {
  const { db, calls, channel } = fixture(async () => ({ text: "", calls: [], messages: [] }));
  t.after(() => db.raw.close());
  const room = personalConversation(db);
  const browser = { id: randomUUID(), expiresAt: db.clock() + 60_000 };
  const host = { session: randomUUID(), platform: "windows" as const, shell: "powershell", cwd: "C:\\work" };
  hello(db, host);
  submit(db, room.id, { id: "browser", text: "Make a report.", mode: "steer" }, browser.id);
  const run = claimRun(db)!;
  const grant = newGrant(db, room.id, 1, browser);
  queueHostCommand(db, run, "pending-command", "Write-Output 'test'", null);

  async function sendSteering(messageId: number, text: string) {
    const update = { update_id: messageId, message: {
      chat: privateChat, from: { id: owner }, message_thread_id: 9, message_id: messageId, text,
    } };
    const before = calls.length;
    await channel.handle(update);
    await channel.handle(update);
    assert.equal(calls.length, before + 1);
    assert.equal(calls[before].method, "sendMessage");
    assert.equal(calls[before].fields.message_thread_id, 9);
    assert.deepEqual(calls[before].fields.reply_parameters, { message_id: messageId, allow_sending_without_reply: true });
    assert.match(String(calls[before].fields.text), /Direct access will be revoked\. Continue\?/);
    const [buttons] = (calls[before].fields.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    assert.deepEqual(buttons.map(({ text }) => text), ["Yes", "No"]);
    return async (yes: boolean, user = owner) => channel.handle({ update_id: messageId + 100, callback_query: {
      id: "callback-" + messageId, from: { id: user }, data: buttons[yes ? 0 : 1].callback_data,
      message: { chat: privateChat, message_thread_id: 9, message_id: 1001 + before },
    } });
  }

  const rejected = await sendSteering(1, "Use bullet points.");
  assert.equal(snapshot(db, room.id).messages.length, 1);
  assert.equal(availableGrant(db, run)?.id, grant.id);
  await rejected(false);
  assert.match(String(calls.at(-1)?.fields.text), /Steering canceled/);
  await rejected(true);
  assert.equal(snapshot(db, room.id).messages.length, 1);
  assert.equal(availableGrant(db, run)?.id, grant.id);

  const stale = await sendSteering(2, "Try a different outline.");
  const replacement = newGrant(db, room.id, 1, browser);
  await stale(true);
  assert.match(String(calls.at(-1)?.fields.text), /Direct grant changed/);
  assert.equal(availableGrant(db, run)?.id, replacement.id);
  assert.equal(snapshot(db, room.id).messages.length, 1);

  queueHostCommand(db, run, "replacement-command", "Write-Output 'test'", null);
  const accepted = await sendSteering(3, "Keep it concise.");
  const second = await sendSteering(4, "Include the summary.");
  await accepted(true, 8);
  assert.equal(availableGrant(db, run)?.id, replacement.id);
  await accepted(true);
  await accepted(true);
  assert.match(String(calls.at(-1)?.fields.text), /Direct is off/);
  assert.equal(availableGrant(db, run), undefined);
  assert.equal(getCommandResult(db, "pending-command").status, "rejected");
  assert.equal(claimCommand(db, host.session, true).command, null);
  assert.equal(getCommandResult(db, "replacement-command").status, "rejected");
  assert.equal(channel.route(run.id)?.thread, 9);
  await second(true);

  await new Runner(db, async ({ messages, tools }) => {
    assert.match(JSON.stringify(messages), /Keep it concise/);
    assert.match(JSON.stringify(messages), /Include the summary/);
    assert.doesNotMatch(JSON.stringify(messages), /bullet points|different outline/);
    assert(!("direct_shell" in tools));
    return { text: "Shared result.", calls: [], messages: [] };
  }, new VirtualClient("http://unused", "", false)).perform(run, new AbortController().signal);
  assert.equal(db.get<{ status: string }>("SELECT status FROM runs WHERE id = ?", run.id)?.status, "completed");
  assert.equal(db.all("SELECT id FROM runs").length, 1);
});
