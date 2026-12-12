export interface TelegramApi {
  call<T = unknown>(method: string, body: object, timeout?: number): Promise<T>;
}

export class TelegramError extends Error {
  readonly code: number;
  readonly retryAfter: number;
  readonly unchanged: boolean;

  constructor(method: string, code: number, retryAfter = 0, unchanged = false) {
    super("Telegram " + method + " failed" + (code ? " (" + code + ")" : ""));
    this.code = code;
    this.retryAfter = retryAfter;
    this.unchanged = unchanged;
  }
}

export function telegramApi(token: string): TelegramApi {
  return {
    async call<T>(method: string, body: object, timeout = 10_000): Promise<T> {
      try {
        const reply = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(timeout),
        });
        const result = (await reply.json()) as {
          ok: boolean;
          result: T;
          error_code?: number;
          description?: string;
          parameters?: { retry_after?: number };
        };
        if (result.ok) return result.result;
        throw new TelegramError(
          method,
          result.error_code ?? reply.status,
          result.parameters?.retry_after,
          Boolean(result.description?.includes("message is not modified")),
        );
      } catch (error) {
        if (error instanceof TelegramError) throw error;
        throw new TelegramError(method, 0);
      }
    },
  };
}

export function logTelegram(error: unknown) {
  console.error(error instanceof TelegramError ? error.message : "Telegram channel operation failed");
}
