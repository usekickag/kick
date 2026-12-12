import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ModelMessage } from "ai";
import { claimRun, personalConversation, snapshot, submit } from "../src/chat.ts";
import { Db } from "../src/database.ts";
import type { ModelDriver } from "../src/model.ts";
import { Runner } from "../src/runner.ts";
import { VirtualClient } from "../src/tools.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const done = { text: "Done", calls: [], messages: [] };
function images(messages: ModelMessage[]) {
  return messages.flatMap(m => m.role === "user" && Array.isArray(m.content)
    ? m.content.filter(p => p.type === "file" && p.mediaType.startsWith("image/")) : []);
}

function setup() {
  const db = new Db(":memory:");
  const room = personalConversation(db).id;
  const requests: string[] = [];
  const virtual = new class extends VirtualClient {
    override async request(path: string) {
      if (path === "/session/close") return Response.json({});
      requests.push(decodeURIComponent(path));
      return new Response(path.endsWith("invalid.png") ? "not an image" : png);
    }
  }("http://unused", "");
  const send = (text: string, id = randomUUID()) => submit(db, room, { id, text, mode: "steer" });
  const perform = (model: ModelDriver) => new Runner(db, model, virtual).perform(claimRun(db)!, AbortSignal.timeout(3000));
  return { db, room, requests, send, perform };
}

test("the model sees uploaded bytes for the prompt and steering, never for quoted or unrelated paths", async t => {
  const { db, room, requests, send, perform } = setup();
  t.after(() => db.raw.close());
  const id = randomUUID();
  const path = "uploads/" + id + "/1-screen shot.PNG";
  const steer = randomUUID();
  const next = "uploads/" + steer + "/1-new.png";
  send(["What is this?", "Attached file: " + path, "Attached file: uploads/" + id + "/2-notes.txt",
    "Attached file: uploads/" + randomUUID() + "/1-other.png", "Attached file: uploads/" + id + "/1-../secret.png"].join("\n"), id);
  const seen: ModelMessage[][] = [];
  await perform(async ({ messages }) => {
    seen.push(messages.slice());
    if (seen.length === 1) send("Compare with\nAttached file: " + next, steer);
    return done;
  });
  assert.deepEqual(requests, [path, next].map(p => "/artifact?path=" + p));
  assert.deepEqual(images(seen[0]), [{ type: "file", mediaType: "image/png", data: png }]);
  assert.equal(images(seen[1]).length, 2);
  assert.doesNotMatch(JSON.stringify(snapshot(db, room)), /iVBORw0KGgo/);
  send("Look at the earlier screenshot");
  const counts: number[] = [];
  await perform(async ({ messages }) => {
    counts.push(images(messages).length);
    if (counts.length > 1) return done;
    const call = { toolName: "virtual", toolCallId: "read", input: { action: "read", path } };
    return { text: "", calls: [call], messages: [{ role: "assistant", content: [{ type: "tool-call", ...call }] }] };
  });
  assert.deepEqual(counts, [0, 1]);
  assert.equal(requests.at(-1), "/artifact?path=" + path);
});

test("invalid images fail before inference and a retry can reuse a previous upload", async t => {
  const { db, room, send, perform } = setup();
  t.after(() => db.raw.close());
  const id = randomUUID();
  send("Attached file: uploads/" + id + "/1-invalid.png", id);
  let calls = 0;
  await perform(async () => { calls++; return done; });
  assert.equal(calls, 0);
  assert.match((snapshot(db, room).runs[0] as { error: string }).error, /recognize the image/);
  const valid = randomUUID();
  const text = "Attached file: uploads/" + valid + "/1-screenshot.png";
  send(text, valid);
  await perform(async () => { throw new Error("offline"); });
  send(text);
  let count = 0;
  await perform(async ({ messages }) => { count = images(messages).length; return done; });
  assert.equal(count, 1);
});
