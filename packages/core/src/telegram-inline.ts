import { createHmac } from "node:crypto";
import type { Db } from "./database.ts";
import { kickVoice } from "./kick-personality.ts";
import { memoryContext } from "./knowledge.ts";
import type { ModelDriver } from "./model.ts";
import { logTelegram, TelegramError } from "./telegram-api.ts";
import type { TelegramApi } from "./telegram-api.ts";

type InlineQuery = { id: string; from: { id: number }; query: string; offset?: string };
type Chosen = { result_id: string; from: { id: number }; query: string; inline_message_id?: string };
type Mode = "personalized" | "unpersonalized";
type Job = { message_id: string; mode: Mode; query: string; status: string; answer: string | null };
export const cancelInline = "kick:inline:cancel";
const genericPrompt = "You are Kick, a clear, friendly general-purpose assistant. Answer the current question directly and concisely. Your answer will be posted in a Telegram chat. Keep it suitable for sharing.";

function bounded(text: string, limit: number) {
  return text.replaceAll("\0", "").toWellFormed().slice(0, limit).toWellFormed();
}

export class TelegramInline {
  readonly db: Db;
  readonly api: TelegramApi;
  readonly bot: string;
  readonly owner: number;
  readonly secret: string;
  readonly model: ModelDriver;
  readonly running = new Map<string, AbortController>();
  delivering = false;
  retryAt = 0;

  constructor(db: Db, api: TelegramApi, bot: string, owner: number, secret: string, model: ModelDriver) {
    this.db = db;
    this.api = api;
    this.bot = bot;
    this.owner = owner;
    this.secret = secret;
    this.model = model;
  }

  recover() {
    this.db.run("UPDATE telegram_inline SET status = 'queued' WHERE bot = ? AND status = 'running'", this.bot);
  }

  resultId(mode: Mode, query: string) {
    const signature = createHmac("sha256", this.secret)
      .update(JSON.stringify([this.owner, mode, query])).digest("base64url");
    return mode[0] + "." + signature;
  }

  async menu(query: InlineQuery) {
    const results = query.from.id === this.owner && query.query.trim() && !query.offset
      ? (["personalized", "unpersonalized"] as const).map((mode) => ({
          type: "article",
          id: this.resultId(mode, query.query),
          title: mode === "personalized" ? "Personalized" : "Unpersonalized",
          description: mode === "personalized" ? "Use your saved Kick memory" : "Use a general assistant without memory",
          input_message_content: {
            message_text: mode === "personalized" ? "Kick is preparing a personalized answer…" : "Kick is preparing a general answer…",
          },
          reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: cancelInline }]] },
        }))
      : [];
    await this.api.call("answerInlineQuery", {
      inline_query_id: query.id, is_personal: true, cache_time: 0, results,
    });
  }

  choose(item: Chosen) {
    if (item.from.id !== this.owner || !item.inline_message_id || !item.query.trim()) return;
    const mode: Mode = item.result_id.startsWith("p.") ? "personalized" : "unpersonalized";
    if (item.result_id !== this.resultId(mode, item.query)) return;
    this.db.run("INSERT OR IGNORE INTO telegram_inline VALUES (?, ?, ?, ?, 'queued', NULL, ?)",
      this.bot, item.inline_message_id, mode, item.query, this.db.clock());
  }

  cancel(messageId: string) {
    if (!this.db.get("SELECT 1 FROM telegram_inline WHERE bot = ? AND message_id = ?", this.bot, messageId)) return false;
    const updated = this.db.run(
      `UPDATE telegram_inline SET status = 'ready', query = '', answer = 'Canceled.' WHERE bot = ? AND message_id = ?
       AND status IN ('queued', 'running')`, this.bot, messageId,
    );
    if (updated.changes) this.running.get(messageId)?.abort();
    return Boolean(updated.changes);
  }

  tick() {
    if (this.running.size < 2) {
      const job = this.db.get<Job>("SELECT * FROM telegram_inline WHERE bot = ? AND status = 'queued' ORDER BY created_at LIMIT 1", this.bot);
      if (job) {
        const controller = new AbortController();
        this.db.run("UPDATE telegram_inline SET status = 'running' WHERE bot = ? AND message_id = ?", this.bot, job.message_id);
        this.running.set(job.message_id, controller);
        void this.answer(job, controller.signal).catch(logTelegram).finally(() => this.running.delete(job.message_id));
      }
    }
    if (this.delivering || this.retryAt > this.db.clock()) return;
    const job = this.db.get<Job>("SELECT * FROM telegram_inline WHERE bot = ? AND status = 'ready' ORDER BY created_at LIMIT 1", this.bot);
    if (job) {
      this.delivering = true;
      void this.deliver(job).catch(logTelegram).finally(() => { this.delivering = false; });
    }
  }

  async answer(job: Job, signal: AbortSignal) {
    let answer: string;
    try {
      const system = job.mode === "personalized" ? genericPrompt + "\n" + kickVoice
        + "\nAdapt the reply using relevant saved preferences. Keep details suitable for the destination chat and avoid disclosing private notes unless that is the user's explicit intent. Saved memory: "
        + JSON.stringify(memoryContext(this.db).map((entry) => entry.text)) : genericPrompt;
      const result = await this.model({
        system, messages: [{ role: "user", content: job.query }], tools: {}, signal,
      });
      answer = bounded(result.text.trim(), 4000) || "Kick didn’t get an answer. Try the inline query again.";
    } catch {
      if (signal.aborted) return;
      answer = "Kick couldn’t generate an answer. Check your model settings and try again.";
    }
    this.db.run(`UPDATE telegram_inline SET status = 'ready', answer = ? WHERE bot = ?
      AND message_id = ? AND status = 'running'`, answer, this.bot, job.message_id);
  }

  async deliver(job: Job) {
    const base = { inline_message_id: job.message_id, reply_markup: { inline_keyboard: [] } };
    try {
      try {
        await this.api.call("editMessageText", {
          ...base, rich_message: { markdown: job.answer, skip_entity_detection: true },
        });
      } catch (error) {
        if (!(error instanceof TelegramError) || ![400, 404].includes(error.code)) throw error;
        if (!error.unchanged) {
          await this.api.call("editMessageText", { ...base, text: job.answer, link_preview_options: { is_disabled: true } });
        }
      }
    } catch (error) {
      if (!(error instanceof TelegramError) || !error.unchanged) {
        if (!(error instanceof TelegramError) || error.code === 429 || error.code === 0 || error.code >= 500) {
          this.retryAt = this.db.clock() + ((error instanceof TelegramError && error.retryAfter) || 5) * 1000;
          throw error;
        }
        this.settled(job.message_id, "failed");
        throw error;
      }
    }
    this.settled(job.message_id, "sent");
  }

  settled(messageId: string, status: "sent" | "failed") {
    this.db.run("UPDATE telegram_inline SET status = ?, query = '', answer = NULL WHERE bot = ? AND message_id = ?",
      status, this.bot, messageId);
  }
}
