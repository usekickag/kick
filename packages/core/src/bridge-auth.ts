import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readBody } from "./http.ts";

const requestLifetime = 30_000;

export function bridgeAuthentication(token: string) {
  const seenNonces = new Map<string, number>();

  return async (req: IncomingMessage, res: ServerResponse, route: string) => {
    const header = /^KickBridge ([0-9]{13})\.([\w-]{22})\.([\w-]{43})$/.exec(req.headers.authorization ?? "");
    if (!header) throw new HttpError(401, "A signed Direct bridge request is required");
    const [, timestamp, nonce, tag] = header;
    const issued = Number(timestamp);
    const expires = issued + requestLifetime;
    const body = await readBody(req);
    const now = Date.now();
    const expected = createHmac("sha256", token)
      .update(`kick-bridge-v1 request\n${route}\n${timestamp}\n${nonce}\n`)
      .update(body)
      .digest("base64url");
    if (
      expires <= now ||
      issued > now + requestLifetime ||
      seenNonces.has(nonce) ||
      !timingSafeEqual(Buffer.from(tag), Buffer.from(expected))
    ) {
      throw new HttpError(401, "A fresh signed Direct bridge request is required");
    }
    for (const [previous, deadline] of seenNonces) {
      if (deadline <= now) seenNonces.delete(previous);
    }
    seenNonces.set(nonce, expires);

    return {
      json(): unknown {
        try {
          return JSON.parse(body.toString("utf8"));
        } catch {
          throw new HttpError(400, "Invalid JSON");
        }
      },
      send(status: number, data: object) {
        const payload = JSON.stringify(data);
        const proof = createHmac("sha256", token)
          .update(`kick-bridge-v1 response\n${route}\n${timestamp}\n${nonce}\n${status}\n`)
          .update(payload)
          .digest("base64url");
        res.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-kick-bridge-proof": proof,
        });
        res.end(payload);
      },
    };
  };
}
