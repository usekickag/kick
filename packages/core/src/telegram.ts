import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { acceptMessage, activeRun, personalConversation, requestStop } from "./chat.ts";
import type { IncomingMessage, Run } from "./chat.ts";
import { secret } from "./credentials.ts";
import type { Db } from "./database.ts";
import { availableGrant } from "./direct.ts";
import type { ModelDriver } from "./model.ts";
import { logTelegram, telegramApi, TelegramError } from "./telegram-api.ts";
import type { TelegramApi } from "./telegram-api.ts";
import { cancelInline, TelegramInline } from "./telegram-inline.ts";

type Chat = { id: number; type: string };
type Thread = { chat: Chat; message_thread_id?: number };
type Message = Thread & { message_id: number; text?: string; from?: { id: number } };
type Callback = { id: string; from: { id: number }; data?: string; inline_message_id?: string; message?: Message };
type DirectSteer = {
  id: string;
  source_id: string;
  prompt_id: number | null;
  run_id: string;
  grant_id: string;
  chat: number;
  thread: number;
  text: string | null;
  status: "pending" | "applied" | "canceled" | "expired";
};
const steerChoice = /^kick:steer:([yn]):([a-f0-9-]{36})$/;
type Route = {
  run_id: string;
  chat: number;
  thread: number;
  conversation_id: string;
  cursor: number;
  delivered_parts: number;
};
type Update = {
  update_id: number;
  message?: Message;
  inline_query?: Parameters<TelegramInline["menu"]>[0];
  chosen_inline_result?: Parameters<TelegramInline["choose"]>[0];
  callback_query?: Callback;
  stopped_message_generation?: Thread & { draft_id: number };
};
type Draft = { route: Route; id: number; text: string; dirty: boolean };
type Event = { id: number; type: string; data: string };

function draftId(run: Run) {
  return createHash("sha256").update(run.id).digest().readUInt32BE(0) & 0x7fff_ffff || 1;
}

function target(chat: number, thread = 0) {
  return { chat_id: chat, ...(thread ? { message_thread_id: thread } : {}) };
}

function chunks(text: string) {
  const result: string[] = [];
  for (let cursor = 0; cursor < text.length; ) {
    let end = Math.min(cursor + 4000, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    result.push(text.slice(cursor, end));
    cursor = end;
  }
  return result;
}

function retryDelay(error: unknown, fallback: number) {
  return ((error instanceof TelegramError && error.retryAfter) || fallback) * 1000;
}

export class TelegramChannel {
  readonly db: Db;
  readonly api: TelegramApi;
  readonly bot: string;
  readonly owner: number;
  readonly inline: TelegramInline;
  readonly drafts = new Map<string, Draft>();
  pumping = false;
  sendAt = 0;

  constructor(
    db: Db,
    model: ModelDriver,
    settings: { token: string; owner: number },
    api = telegramApi(settings.token),
  ) {
    this.db = db;
    this.api = api;
    this.owner = settings.owner;
    this.bot = settings.token.split(":")[0];
    this.inline = new TelegramInline(db, api, this.bot, this.owner, settings.token, model);
  }

  start() {
    this.inline.recover();
    void this.poll().catch(logTelegram);
    setInterval(() => {
      try {
        this.inline.tick();
        if (!this.pumping && this.db.clock() >= this.sendAt) {
          this.pumping = true;
          void this.flush()
            .catch(logTelegram)
            .finally(() => {
              this.pumping = false;
            });
        }
      } catch (error) {
        logTelegram(error);
      }
    }, 350);
  }

  async configure() {
    await this.api.call("setMySettings", {
      supports_inline_queries: true,
      inline_query_placeholder: "Ask Kick",
      inline_feedback_share_denominator: 1,
    });
  }

  async poll() {
    try {
      await this.configure();
    } catch (error) {
      logTelegram(error);
    }
    let offset: number | undefined;
    let idleSince = this.db.clock();
    for (;;) {
      try {
        // Telegram may choose a new update ID after a week without updates.
        if (this.db.clock() - idleSince > 6 * 24 * 60 * 60 * 1000) offset = undefined;
        const updates = await this.api.call<Update[]>(
          "getUpdates",
          {
            offset,
            timeout: 25,
            allowed_updates: [
              "message",
              "inline_query",
              "chosen_inline_result",
              "callback_query",
              "stopped_message_generation",
            ],
          },
          35_000,
        );
        for (const update of updates) {
          // Durable inputs are accepted before advancing the Telegram offset.
          await this.handle(update);
          offset = update.update_id + 1;
          idleSince = this.db.clock();
        }
      } catch (error) {
        logTelegram(error);
        await sleep(retryDelay(error, 5));
      }
    }
  }

  route(runId: string) {
    return this.db.get<Route>(
      `SELECT t.*, r.conversation_id FROM telegram_run_routes t JOIN runs r ON r.id = t.run_id
       WHERE t.bot = ? AND t.run_id = ? AND t.chat = ?`,
      this.bot,
      runId,
      this.owner,
    );
  }

  addRoute(runId: string, chat: number, thread: number, cursor: number) {
    this.db.run(
      `INSERT OR IGNORE INTO telegram_run_routes(bot, run_id, chat, thread, cursor) VALUES (?, ?, ?, ?, ?)`,
      this.bot,
      runId,
      chat,
      thread,
      cursor,
    );
  }

  privateChat(chat: Chat) {
    return chat.type === "private" && chat.id === this.owner;
  }

  async handle(update: Update) {
    if (update.inline_query) {
      try {
        await this.inline.menu(update.inline_query);
      } catch (error) {
        logTelegram(error);
      }
    } else if (update.chosen_inline_result) {
      this.inline.choose(update.chosen_inline_result);
    } else if (update.callback_query?.data === cancelInline) {
      const callback = update.callback_query;
      const canceled =
        callback.from.id === this.owner && callback.inline_message_id && this.inline.cancel(callback.inline_message_id);
      try {
        await this.api.call("answerCallbackQuery", {
          callback_query_id: callback.id,
          text: canceled ? "Canceled" : "This request can’t be canceled",
        });
      } catch (error) {
        logTelegram(error);
      }
    } else if (update.callback_query) {
      const choice = steerChoice.exec(update.callback_query.data ?? "");
      if (choice) await this.confirmSteering(update.callback_query, choice[2], choice[1] === "y");
    } else if (update.stopped_message_generation) {
      const stop = update.stopped_message_generation;
      if (!this.privateChat(stop.chat)) return;
      const run = activeRun(this.db, personalConversation(this.db).id);
      const route = run && this.route(run.id);
      if (run && route?.thread === (stop.message_thread_id ?? 0) && draftId(run) === stop.draft_id) {
        requestStop(this.db, run.id);
      }
    } else if (update.message) {
      await this.message(update.message);
    }
  }

  async message(message: Message) {
    if (!this.privateChat(message.chat) || message.from?.id !== this.owner || !message.text?.trim()) return;
    const thread = message.message_thread_id ?? 0;
    const text = message.text.trim();
    const room = personalConversation(this.db);
    const [command] = text.split(/\s+/, 1);
    const verb = command.split("@", 1)[0].toLowerCase();
    if (verb === "/stop" || verb === "/start" || verb === "/help" || (verb === "/next" && text === command)) {
      if (verb === "/stop") {
        const run = activeRun(this.db, room.id);
        if (run) {
          const cursor = this.db.get<{ id: number }>(
            "SELECT coalesce(max(id), 0) AS id FROM events WHERE run_id = ?",
            run.id,
          )!.id;
          this.addRoute(run.id, message.chat.id, thread, cursor);
          requestStop(this.db, run.id);
          return;
        }
      }
      const reply =
        verb === "/stop"
          ? "There’s no active request."
          : "Send a message to talk to Kick or steer active work. Use /next followed by a request to queue it, or /stop to stop. Type my @username in any chat for inline answers.";
      try {
        await this.api.call("sendMessage", { ...target(message.chat.id, thread), text: reply });
      } catch (error) {
        logTelegram(error);
      }
      return;
    }
    const id = ["telegram", this.bot, message.chat.id, message.message_id].join(":");
    const mode = verb === "/next" ? "followup" : "steer";
    const input: IncomingMessage = { id, text: mode === "followup" ? text.slice(command.length).trim() : text, mode };
    const pending = this.db.transaction(() => {
      const previous = this.db.get<DirectSteer>(
        "SELECT * FROM telegram_direct_steers WHERE bot = ? AND source_id = ?",
        this.bot,
        id,
      );
      if (previous) return previous;
      const existing = this.db.get<{ conversation_id: string }>(
        "SELECT conversation_id FROM messages WHERE id = ?",
        id,
      );
      if (existing && existing.conversation_id !== room.id) return;
      const run = !existing && input.mode === "steer" ? activeRun(this.db, room.id) : undefined;
      const grant = run && availableGrant(this.db, run, { requireOnline: false });
      if (run && grant) {
        return this.db.get<DirectSteer>(
          `INSERT INTO telegram_direct_steers
          (bot, id, source_id, run_id, grant_id, chat, thread, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          this.bot,
          randomUUID(),
          id,
          run.id,
          grant.id,
          message.chat.id,
          thread,
          input.text,
        );
      }
      this.submitMessage(room.id, input, message.chat.id, thread);
    });
    if (pending?.status !== "pending" || pending.prompt_id !== null) return;
    const prompt = await this.api.call<{ message_id: number }>("sendMessage", {
      ...target(pending.chat, pending.thread),
      text: "If you steer in Telegram, Direct access will be revoked. Continue?",
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Yes", callback_data: `kick:steer:y:${pending.id}` },
            { text: "No", callback_data: `kick:steer:n:${pending.id}` },
          ],
        ],
      },
    });
    this.db.run(
      "UPDATE telegram_direct_steers SET prompt_id = ? WHERE bot = ? AND id = ?",
      prompt.message_id,
      this.bot,
      pending.id,
    );
  }

  private submitMessage(room: string, input: IncomingMessage, chat: number, thread: number) {
    const accepted = acceptMessage(this.db, room, input, null);
    const origin = this.db.get<{ id: number }>(
      `SELECT id FROM events WHERE run_id = ? AND type = 'message.created'
       AND json_extract(data, '$.id') = ?`,
      accepted.runId,
      input.id,
    )!;
    this.addRoute(accepted.runId, chat, thread, origin.id);
  }

  private async confirmSteering(callback: Callback, id: string, confirmed: boolean) {
    const { message } = callback;
    const status =
      callback.from.id === this.owner && message && this.privateChat(message.chat)
        ? this.db.transaction(() => {
            const pending = this.db.get<DirectSteer>(
              `SELECT * FROM telegram_direct_steers
            WHERE bot = ? AND id = ? AND chat = ? AND prompt_id = ?`,
              this.bot,
              id,
              message.chat.id,
              message.message_id,
            );
            if (!pending) return;
            if (pending.status !== "pending") return pending.status;
            let result: Exclude<DirectSteer["status"], "pending"> = "canceled";
            if (confirmed) {
              const room = personalConversation(this.db);
              const run = activeRun(this.db, room.id);
              result = "expired";
              if (run?.id === pending.run_id && pending.text !== null) {
                const grant = availableGrant(this.db, run, { requireOnline: false });
                if (!grant || grant.id === pending.grant_id) {
                  this.submitMessage(
                    room.id,
                    { id: pending.source_id, text: pending.text, mode: "steer" },
                    pending.chat,
                    pending.thread,
                  );
                  result = "applied";
                }
              }
            }
            this.db.run(
              "UPDATE telegram_direct_steers SET text = NULL, status = ? WHERE bot = ? AND id = ?",
              result,
              this.bot,
              id,
            );
            return result;
          })
        : undefined;
    const replies = {
      applied: "Your steering was sent. Direct is off.",
      canceled: "Steering canceled.",
      expired: "The active run or Direct grant changed. Send your message again to steer.",
    };
    const reply = status ? replies[status] : "This confirmation is unavailable.";
    try {
      await this.api.call("answerCallbackQuery", { callback_query_id: callback.id, text: reply });
    } catch (error) {
      logTelegram(error);
    }
    if (!status || !message) return;
    try {
      await this.api.call("editMessageText", {
        chat_id: message.chat.id,
        message_id: message.message_id,
        text: reply,
        reply_markup: { inline_keyboard: [] },
      });
    } catch (error) {
      if (!(error instanceof TelegramError) || !error.unchanged) logTelegram(error);
    }
  }

  draftFor(run: Run) {
    const route = this.route(run.id);
    if (!route) return undefined;
    const draft: Draft = { route, id: draftId(run), text: "", dirty: true };
    this.drafts.set(run.id, draft);
    return (text: string) => {
      if (!text) {
        if (this.drafts.get(run.id) === draft) this.drafts.delete(run.id);
      } else {
        draft.text = text.toWellFormed();
        draft.dirty = true;
      }
    };
  }

  advance(route: Route, event: Event) {
    this.db.run(
      "UPDATE telegram_run_routes SET cursor = ?, delivered_parts = 0 WHERE bot = ? AND run_id = ?",
      event.id,
      this.bot,
      route.run_id,
    );
  }

  async deliverRoute(route: Route) {
    const events = this.db.all<Event>(
      "SELECT id, type, data FROM events WHERE run_id = ? AND id > ? ORDER BY id LIMIT 100",
      route.run_id,
      route.cursor,
    );
    for (const event of events) {
      const data = JSON.parse(event.data) as { role?: string; text?: string };
      const text =
        event.type === "message.created" && data.role === "assistant"
          ? data.text
          : event.type === "run.stopped"
            ? "Stopped."
            : ["run.failed", "run.interrupted"].includes(event.type)
              ? "Kick couldn’t finish that request."
              : undefined;
      if (!text) {
        this.advance(route, event);
        continue;
      }
      try {
        if (!route.delivered_parts) {
          try {
            await this.api.call("sendRichMessage", {
              ...target(route.chat, route.thread),
              rich_message: { markdown: text, skip_entity_detection: true },
            });
            this.advance(route, event);
            return true;
          } catch (error) {
            if (!(error instanceof TelegramError) || ![400, 404].includes(error.code)) throw error;
          }
        }
        const parts = chunks(text);
        const index = route.delivered_parts;
        await this.api.call("sendMessage", {
          ...target(route.chat, route.thread),
          text: parts[index],
          link_preview_options: { is_disabled: true },
        });
        if (index + 1 === parts.length) this.advance(route, event);
        else
          this.db.run(
            "UPDATE telegram_run_routes SET delivered_parts = ? WHERE bot = ? AND run_id = ?",
            index + 1,
            this.bot,
            route.run_id,
          );
      } catch (error) {
        if (error instanceof TelegramError && error.code === 429) throw error;
        // Sending is not idempotent. An ambiguous timeout is recorded instead of automatically posting again.
        this.db.transaction(() => {
          this.advance(route, event);
          this.db.event(route.conversation_id, null, "telegram.delivery_unconfirmed", { eventId: event.id });
        });
        logTelegram(error);
      }
      return true;
    }
    return false;
  }

  async flush() {
    try {
      const pending = this.db.all<Route>(
        `SELECT t.*, r.conversation_id FROM telegram_run_routes t JOIN runs r ON r.id = t.run_id
         WHERE t.bot = ? AND t.chat = ? AND EXISTS (SELECT 1 FROM events e WHERE e.run_id = t.run_id AND e.id > t.cursor)
         ORDER BY t.cursor`,
        this.bot,
        this.owner,
      );
      for (const route of pending) {
        if (await this.deliverRoute(route)) {
          this.sendAt = this.db.clock() + 1050;
          return;
        }
      }
      const draft = [...this.drafts.values()].find((item) => item.dirty);
      if (draft) {
        draft.dirty = false;
        try {
          await this.api.call("sendMessageDraft", {
            ...target(draft.route.chat, draft.route.thread),
            draft_id: draft.id,
            text: draft.text,
            can_stop: true,
          });
        } catch (error) {
          if (error instanceof TelegramError && error.code === 429) draft.dirty = true;
          throw error;
        }
        this.sendAt = this.db.clock() + 1050;
      }
    } catch (error) {
      this.sendAt = this.db.clock() + retryDelay(error, 5);
      throw error;
    }
  }
}

export function telegramFromEnv(db: Db, model: ModelDriver) {
  const token = secret("KICK_TELEGRAM_BOT_TOKEN");
  const ownerId = process.env.KICK_TELEGRAM_OWNER_ID?.trim();
  if (!token && !ownerId) return undefined;
  const owner = Number(ownerId);
  if (
    !token ||
    !/^\d+:[\w-]+$/.test(token) ||
    !ownerId ||
    !/^\d+$/.test(ownerId) ||
    !Number.isSafeInteger(owner) ||
    owner <= 0
  ) {
    console.error("Telegram requires a bot token and a numeric owner user ID.");
    return undefined;
  }
  return new TelegramChannel(db, model, { token, owner });
}
