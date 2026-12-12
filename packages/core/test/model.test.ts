import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { z } from "zod";
import { Db } from "../src/database.ts";
import { readJson, send } from "../src/http.ts";
import { modelFromEnv, modelSelection } from "../src/model.ts";

test("the compatible provider calls tools, streams text, and keeps provider failures out of logs", async (t) => {
  let request: unknown;
  let rejectStreaming = false;
  const server = createServer(
    (req, res) =>
      void (async () => {
        assert.equal(req.url, "/v1/chat/completions");
        request = await readJson(req);
        if ((request as { stream?: boolean }).stream) {
          if (rejectStreaming) {
            send(res, 401, { error: { message: "provider echoed fixture-token" } });
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (const [index, delta] of [{ role: "assistant", content: "Kick " }, { content: "draft." }, {}].entries()) {
            const chunk = {
              id: "fixture-stream",
              object: "chat.completion.chunk",
              model: "fixture",
              created: 1,
              choices: [{ index: 0, delta, finish_reason: index === 2 ? "stop" : null }],
            };
            res.write("data: " + JSON.stringify(chunk) + "\n\n");
          }
          res.end("data: [DONE]\n\n");
          return;
        }
        send(res, 200, {
          id: "fixture-answer",
          object: "chat.completion",
          model: "fixture",
          created: 1,
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "fixture-call",
                    type: "function",
                    function: { name: "virtual", arguments: '{"action":"list"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
        });
      })().catch((error: unknown) => send(res, 500, { error: String(error) })),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = server.address();
  assert(endpoint && typeof endpoint === "object");
  const settings = {
    KICK_MODEL_PROVIDER: "compatible",
    KICK_MODEL: "fixture",
    KICK_MODEL_BASE_URL: "http://127.0.0.1:" + endpoint.port + "/v1",
    KICK_MODEL_API_KEY: "fixture-token",
  };
  const old = Object.keys(settings).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, settings);
  try {
    const options = {
      system: "You are Kick.",
      messages: [{ role: "user" as const, content: "List my Virtual workspace." }],
      tools: {
        virtual: { description: "Virtual workspace", inputSchema: z.object({ action: z.literal("list") }) },
      },
      signal: AbortSignal.timeout(3000),
    };
    const result = await modelFromEnv()(options);
    assert.equal(result.calls[0]?.toolName, "virtual");
    assert.deepEqual(result.calls[0]?.input, { action: "list" });
    assert.match(JSON.stringify(request), /"tools":\[/);
    const db = new Db(":memory:");
    try {
      const selection = modelSelection(db);
      const originalDriver = selection.driver();
      assert.deepEqual(selection.select("another-model"), { name: "another-model", provider: "compatible" });
      assert.equal(modelSelection(db).info().name, "another-model");
      await originalDriver(options);
      assert.match(JSON.stringify(request), /"model":"fixture"/);
      await selection.driver()(options);
      assert.match(JSON.stringify(request), /"model":"another-model"/);
    } finally {
      db.raw.close();
    }
    const deltas: string[] = [];
    const streamed = await modelFromEnv()({
      system: "You are Kick.",
      messages: [{ role: "user", content: "Give me a draft." }],
      tools: {},
      signal: AbortSignal.timeout(3000),
      onTextDelta: (delta) => deltas.push(delta),
    });
    assert.deepEqual(deltas, ["Kick ", "draft."]);
    assert.equal(streamed.text, "Kick draft.");
    rejectStreaming = true;
    const logs = t.mock.method(console, "error", () => {});
    await assert.rejects(
      () =>
        modelFromEnv()({
          system: "You are Kick.",
          messages: [{ role: "user", content: "Give me a draft." }],
          tools: {},
          signal: AbortSignal.timeout(3000),
          onTextDelta: () => {},
        }),
      /The model stream failed/,
    );
    assert.equal(logs.mock.callCount(), 0);
  } finally {
    for (const [name, value] of old) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const closed = once(server, "close");
    server.closeAllConnections();
    server.close();
    await closed;
  }
});
