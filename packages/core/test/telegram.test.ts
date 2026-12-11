import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { addMessage, claimRun, personalConversation, snapshot, submit } from "../src/chat.ts";
import { Db } from "../src/database.ts";
import { saveMemory } from "../src/knowledge.ts";
import type { ModelDriver } from "../src/model.ts";
import { TelegramChannel } from "../src/telegram.ts";
import type { TelegramApi } from "../src/telegram-api.ts";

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
      return true as T;
    },
  };
  const channel = new TelegramChannel(db, model, { token: "123:fixture", owner }, api);
  return { db, calls, channel };
}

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
  assert.deepEqual(options.map((item) => item.title), ["Personalized", "Unpersonalized"]);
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
  assert.equal(db.all("SELECT * FROM telegram_inline").length, 0);

  for (const [index, option] of options.entries()) {
    const event = {
      update_id: 5 + index, chosen_inline_result: {
        inline_message_id: "sent-" + index, from: { id: owner }, query, result_id: option.id,
      },
    };
    await channel.handle(event);
    await channel.handle(event);
    await drain(channel, index + 1);
  }
  assert.equal(contexts.length, 2);
  assert.match(contexts[0].system, /violet example/);
  assert.match(contexts[0].system, /Default to lowercase in casual prose/);
  assert.doesNotMatch(contexts[1].system, /violet|Saved memory/);
  assert.doesNotMatch(contexts[1].system, /Default to lowercase/);
  for (const context of contexts) {
    assert.deepEqual(context.messages, [{ role: "user", content: query }]);
    assert.deepEqual(context.tools, {});
  }
  assert.deepEqual(calls.filter((call) => call.method === "editMessageText").map((call) => call.fields.inline_message_id),
    ["sent-0", "sent-1"]);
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
      inline_message_id: "sent", from: { id: owner }, query, result_id: channel.inline.resultId("unpersonalized", query),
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

test("regular Telegram shares Kick’s web chat without publishing earlier web replies", async () => {
  const { db, calls, channel } = fixture(async () => ({ text: "", calls: [], messages: [] }));
  const chat = personalConversation(db);
  const web = submit(db, chat.id, { id: "web-message", text: "Make a report.", mode: "steer" });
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
