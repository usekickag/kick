import type { UserModelMessage } from "ai";
import type { Message } from "./chat.ts";
import { HttpError } from "./http.ts";
import type { VirtualClient } from "./tools.ts";

const fileLimit = 16 * 1024 * 1024;
const turnLimit = 2 * fileLimit;

function mediaType(bytes: Buffer) {
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return "image/gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
}

// A composer upload belongs to its message UUID. Never resolve arbitrary paths
// mentioned by a model, a document, or another conversation as attachments.
export function imagePaths(message: Message) {
  if (message.role !== "user" || message.author_agent_id) return [];
  const paths = new Set<string>();
  for (const line of message.text.split("\n")) {
    const match = /^Attached file: (uploads\/([\da-f-]{36})\/\d+-[\p{L}\p{N}_. -]+\.(?:png|jpe?g|webp|gif))$/iu.exec(line);
    if (match && match[2] === message.id) paths.add(match[1]);
  }
  return [...paths];
}

// The bytes live only in this turn's model context, never in the chat log.
export class TurnImages {
  readonly messages = new Map<string, UserModelMessage>();
  private readonly loaded = new Set<string>();
  private remaining = turnLimit;

  async attach(path: string, virtual: VirtualClient, signal: AbortSignal) {
    const message = this.messages.get(path);
    if (!message || this.loaded.has(path)) return;
    if (this.loaded.size >= 16 || this.remaining <= 0) throw new HttpError(413, "Send fewer images in one turn.");
    const limit = Math.min(fileLimit, this.remaining);
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      const response = await virtual.request("/artifact?path=" + encodeURIComponent(path),
        AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      if (!response.body) throw new Error();
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > limit) throw new HttpError(413, "Images exceed the size limit. Send smaller images.");
        chunks.push(chunk);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof HttpError && error.status === 413) throw error;
      throw new HttpError(502, "Couldn’t load the attached image. Attach it again.");
    }
    const image = Buffer.concat(chunks, size);
    const type = mediaType(image);
    if (!type) throw new HttpError(400, "Couldn’t recognize the image. Attach a PNG, JPEG, WebP or GIF.");
    if (typeof message.content === "string") message.content = [{ type: "text", text: message.content }];
    message.content.push({ type: "file", data: image, mediaType: type });
    this.remaining -= size;
    this.loaded.add(path);
  }
}
