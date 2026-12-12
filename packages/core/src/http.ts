import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

export function errorResponse(res: ServerResponse, error: unknown) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (error instanceof HttpError) {
    send(res, error.status, { error: error.message });
  } else {
    console.error("Unexpected HTTP handler failure", {
      type: error instanceof Error ? error.constructor.name : typeof error,
    });
    send(res, 500, { error: "Internal error" });
  }
}

export function requireBearer(req: IncomingMessage, token: string) {
  if (!hasBearer(req, token)) throw new HttpError(401, "A valid bearer token is required");
}

export function hasBearer(req: IncomingMessage, token: string) {
  const supplied = Buffer.from(req.headers.authorization ?? "");
  const expected = Buffer.from("Bearer " + token);
  return Boolean(token && supplied.length === expected.length && timingSafeEqual(supplied, expected));
}

export async function readBody(req: IncomingMessage, limit = 512 * 1024) {
  if (Number(req.headers["content-length"]) > limit) {
    throw new HttpError(413, "Request body is too large");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > limit) throw new HttpError(413, "Request body is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req: IncomingMessage): Promise<unknown> {
  const buffer = await readBody(req);
  try {
    return JSON.parse(buffer.toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

