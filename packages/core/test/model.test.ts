import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { z } from "zod";
import { Db } from "../src/database.ts";
import { readJson, send } from "../src/http.ts";
import { modelFromEnv, modelSelection } from "../src/model.ts";
import { parseCatalog } from "../src/model-catalog.ts";
import { app } from "../src/server.ts";
import { VirtualClient } from "../src/tools.ts";

test("saved keys are encrypted, tied to fixed providers and reloaded without stale catalogs", async t => {
  const db = new Db(":memory:");
  const env = {
    KICK_API_TOKEN: "key-storage-test-token-123456", KICK_API_TOKEN_FILE: "",
    KICK_MODEL_PROVIDER: "compatible", KICK_MODEL_BASE_URL: "https://openrouter.ai/api/v1",
    KICK_MODEL: "fixture", KICK_MODEL_PROVIDERS: "[]", KICK_MODEL_PROVIDERS_FILE: "",
    KICK_MODEL_API_KEY: "fixture-initial", KICK_MODEL_API_KEY_FILE: "", KICK_MODEL_IDS: "",
  };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    db.raw.close();
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const mock = t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    assert.equal(init?.redirect, "error");
    const header = new Headers(init.headers).get("authorization");
    if (String(input) === "https://openrouter.ai/api/v1/key") {
      return new Response(null, { status: header === "Bearer rejected-key" ? 401 : 200 });
    }
    assert.equal(String(input), "https://openrouter.ai/api/v1/models");
    const id = header === "Bearer fixture-new" ? "updated" : "original";
    return Response.json({ data: [{ id }] });
  });
  const models = modelSelection(db);
  assert.equal((await models.catalog())[0].id, "original");
  const info = await models.saveKey({ preset: "openrouter", apiKey: "fixture-new" });
  assert.equal(info.id, "default");
  assert.equal(models.providers.length, 1);
  assert.equal((await models.catalog())[0].id, "updated");
  await assert.rejects(models.saveKey({ preset: "openrouter", apiKey: "rejected-key" }), /verify this OpenRouter key/);
  const stored = JSON.stringify(db.all("SELECT * FROM provider_keys"));
  assert.doesNotMatch(stored + JSON.stringify(models.providers), /fixture-new|rejected-key/);
  assert.equal((await modelSelection(db).catalog())[0].id, "updated");
  assert.equal(mock.mock.callCount(), 5);
});

test("the model API requires authentication and enforces the key's catalog and effort choices", async () => {
  const db = new Db(":memory:");
  const apiToken = "model-api-fixture-token-12345";
  const headers = { authorization: "Bearer " + apiToken, "content-type": "application/json" };
  const models = [
    { id: "deepseek/fixture", label: "Fixture", efforts: ["low", "high"] as const },
    { id: "xiaomi/fixture", label: "Toggle", efforts: ["off", "on"] as const, defaultEffort: "on" as const },
  ];
  const server = app({
    db, apiToken, bridgeToken: "another-fixture-token-12345", browserToken: "",
    virtual: new VirtualClient("http://unused", "", false),
    models: {
      saveKey: async () => { throw new Error("Unexpected provider change"); },
      providers: [{ id: "default", title: "OpenRouter", icon: "openrouter", manual: false }],
      info: () => ({ name: "original", provider: "compatible", providerId: "default", router: true }),
      catalog: async () => models.map(model => ({ ...model, efforts: [...model.efforts] })),
      select: (name, effort) => ({ name, effort, provider: "compatible", providerId: "default", router: true }),
      driver: () => { throw new Error("No inference during selection"); },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const base = "http://127.0.0.1:" + address.port;
    assert.equal((await fetch(base + "/models")).status, 401);
    assert.equal((await fetch(base + "/providers")).status, 401);
    assert.equal((await fetch(base + "/providers", { method: "POST" })).status, 401);
    assert.equal((await fetch(base + "/providers", { method: "POST", headers,
      body: JSON.stringify({ preset: "openai", apiKey: "key", baseURL: "https://example.com" }),
    })).status, 400);
    assert.deepEqual(await (await fetch(base + "/providers", { headers })).json(),
      [{ id: "default", title: "OpenRouter", icon: "openrouter", manual: false }]);
    assert.equal((await fetch(base + "/model", {
      method: "PATCH", headers, body: JSON.stringify({ providerId: "unknown", name: "deepseek/fixture" }),
    })).status, 400);
    assert.deepEqual(await (await fetch(base + "/models", { headers })).json(), models);
    const pick = (name: string, effort?: string) => fetch(base + "/model", {
      method: "PATCH", headers, body: JSON.stringify({ name, effort }),
    });
    assert.equal((await pick("missing")).status, 400);
    assert.equal((await pick("deepseek/fixture", "max")).status, 400);
    assert.equal((await pick("deepseek/fixture", "low")).status, 200);
    assert.equal((await pick("deepseek/fixture", "off")).status, 400);
    assert.equal((await pick("xiaomi/fixture", "high")).status, 400);
    assert.equal((await (await pick("xiaomi/fixture")).json()).effort, "on");
    assert.equal((await (await pick("xiaomi/fixture", "off")).json()).effort, "off");
  } finally {
    server.closeAllConnections();
    server.close();
    db.raw.close();
  }
});

test("the picker keeps chat models, deduplicates IDs and orders only supported effort levels", () => {
  const result = parseCatalog({ data: [
    { id: "openai/fixture", name: "OpenAI: Fixture", supported_parameters: ["tools"],
      reasoning: { mandatory: true, supported_efforts: ["high", "low", "none", "high", "unknown"], default_effort: "high" } },
    { id: "openai/fixture" }, { id: "openai/fixture:batch" },
    { id: "image", architecture: { output_modalities: ["image"] } },
    { id: "no-tools", supported_parameters: ["temperature"] }, { id: null },
    { id: "simple" },
  ] }, true);
  assert.deepEqual(result.map(model => model.id), ["openai/fixture", "simple"]);
  assert.deepEqual(result[0], { id: "openai/fixture", label: "Fixture", efforts: ["low", "high"], defaultEffort: "high" });
  assert.deepEqual(result[1].efforts, []);
  assert.deepEqual(parseCatalog({ data: [
    { id: "vision", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } },
    { id: "chat", architecture: { input_modalities: ["text"] } },
  ] }, true).map(model => model.imageInput), [true, false]);
});

test("only optional OpenRouter reasoning without effort levels gets the two-stop slider", () => {
  const base = { id: "xiaomi/mimo-v2.6-flash", supported_parameters: ["tools", "reasoning"], reasoning: { mandatory: false } };
  const data = [
    base,
    { ...base, id: "xiaomi/mimo-v2.6-pro", reasoning: { mandatory: false, default_enabled: false } },
    { ...base, id: "required", reasoning: { mandatory: true } },
    { ...base, id: "plain", supported_parameters: ["tools"] },
    { ...base, id: "graded", reasoning: { mandatory: false, supported_efforts: ["high", "none", "low"] } },
  ];
  const models = parseCatalog({ data }, true);
  assert.deepEqual(models.map(item => item.efforts), [["off", "on"], ["off", "on"], [], [], ["none", "low", "high"]]);
  assert.equal(models[0].defaultEffort, "on");
  assert.equal(models[1].defaultEffort, "off");
  assert.deepEqual(parseCatalog({ data: [base] }, false)[0].efforts, []);
});

test("OpenRouter saves binary reasoning and sends a boolean instead of an effort string", async t => {
  const db = new Db(":memory:");
  const settings = { KICK_MODEL_PROVIDER: "compatible", KICK_MODEL_BASE_URL: "https://openrouter.ai/api/v1",
    KICK_MODEL_API_KEY: "fixture-token", KICK_MODEL: "xiaomi/mimo-v2.6-flash", KICK_MODEL_PROVIDERS: "[]" };
  const old = Object.keys(settings).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, settings);
  let request: Record<string, unknown> = {};
  const mock = t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    request = JSON.parse(String(init?.body));
    return Response.json({ id: "fixture", object: "chat.completion", model: "fixture", created: 1,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
  });
  try {
    const selection = modelSelection(db);
    for (const effort of ["off", "on", "high"] as const) {
      selection.select(effort === "high" ? "deepseek/fixture" : settings.KICK_MODEL, effort);
      const restored = modelSelection(db);
      assert.equal(restored.info().effort, effort);
      await restored.driver()({ system: "Test", messages: [{ role: "user", content: "Hello" }],
        tools: {}, signal: AbortSignal.timeout(3000) });
      assert.deepEqual(request.reasoning, effort === "high" ? { effort } : { enabled: effort === "on" });
      assert.equal(request.reasoning_effort, undefined);
    }
  } finally {
    mock.mock.restore();
    db.raw.close();
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the compatible provider calls tools, streams text, and keeps provider failures out of logs", async (t) => {
  let request: unknown;
  let endpointUsed: string | undefined;
  let catalogCalls = 0;
  let rejectStreaming = false;
  const server = createServer((req, res) => void (async () => {
    if (req.url === "/v1/models") {
      assert.equal(req.headers.authorization, "Bearer fixture-token");
      catalogCalls++;
      send(res, 200, { data: [{ id: "another-model", reasoning: { supported_efforts: ["low", "high"] } }] });
      return;
    }
    if (req.url === "/second/models") {
      assert.equal(req.headers.authorization, "Bearer other-token");
      send(res, 200, { data: [{ id: "fixture" }, { id: "another-model" }] });
      return;
    }
    endpointUsed = req.url;
    assert.equal(req.headers.authorization, req.url === "/second/chat/completions" ? "Bearer other-token" : "Bearer fixture-token");
    request = await readJson(req);
    if ((request as { stream?: boolean }).stream) {
      if (rejectStreaming) {
        send(res, 401, { error: { message: "provider echoed fixture-token" } });
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [index, delta] of [{ role: "assistant", content: "Kick " }, { content: "draft." }, {}].entries()) {
        const chunk = {
          id: "fixture-stream", object: "chat.completion.chunk", model: "fixture", created: 1,
          choices: [{ index: 0, delta, finish_reason: index === 2 ? "stop" : null }],
        };
        res.write("data: " + JSON.stringify(chunk) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    send(res, 200, {
      id: "fixture-answer", object: "chat.completion", model: "fixture", created: 1,
      choices: [{
        index: 0, finish_reason: "tool_calls",
        message: { role: "assistant", content: null, tool_calls: [{
          id: "fixture-call", type: "function",
          function: { name: "virtual", arguments: '{"action":"list"}' },
        }] },
      }],
      usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    });
  })().catch((error: unknown) => send(res, 500, { error: String(error) })));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = server.address();
  assert(endpoint && typeof endpoint === "object");
  const settings = {
    KICK_MODEL_PROVIDER: "compatible",
    KICK_MODEL: "fixture",
    KICK_MODEL_BASE_URL: "http://127.0.0.1:" + endpoint.port + "/v1",
    KICK_MODEL_API_KEY: "fixture-token",
    KICK_MODEL_IDS: "",
    KICK_MODEL_PROVIDERS: JSON.stringify([{ id: "second", title: "Other", baseURL: "http://127.0.0.1:" + endpoint.port + "/second",
      apiKey: "other-token", models: ["another-model"] }]),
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
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    await modelFromEnv()({ ...options, messages: [{ role: "user", content: [
      { type: "text", text: "Describe this screenshot" }, { type: "file", data: png, mediaType: "image/png" },
    ] }] });
    const payload = request as { messages: { content: unknown }[] };
    assert.deepEqual(payload.messages.at(-1)?.content, [
      { type: "text", text: "Describe this screenshot" },
      { type: "image_url", image_url: { url: "data:image/png;base64," + png.toString("base64") } },
    ]);
    const db = new Db(":memory:");
    try {
      const selection = modelSelection(db);
      const originalDriver = selection.driver();
      assert.deepEqual(selection.select("another-model"), { name: "another-model", provider: "compatible", providerId: "default" });
      assert.equal(modelSelection(db).info().name, "another-model");
      await originalDriver(options);
      assert.match(JSON.stringify(request), /"model":"fixture"/);
      await selection.driver()(options);
      assert.match(JSON.stringify(request), /"model":"another-model"/);
      const [models] = await Promise.all([selection.catalog(), selection.catalog()]);
      assert.equal(models[0].id, "another-model");
      assert.equal(catalogCalls, 1);
      selection.select("another-model", "high");
      const restarted = modelSelection(db);
      assert.equal(restarted.info().effort, "high");
      await restarted.driver()(options);
      assert.match(JSON.stringify(request), /"reasoning_effort":"high"/);
      await originalDriver(options);
      assert.doesNotMatch(JSON.stringify(request), /reasoning_effort/);
      assert.equal(endpointUsed, "/v1/chat/completions");
      assert.deepEqual(selection.providers.map(provider => provider.id), ["default", "second"]);
      assert.doesNotMatch(JSON.stringify(selection.providers), /other-token|fixture-token|127\.0\.0\.1/);
      assert.deepEqual((await selection.catalog("second")).map(model => model.id), ["another-model"]);
      assert.throws(() => selection.catalog("invalid"), /Unknown model provider/);
      selection.select("another-model", undefined, "second");
      assert.equal(modelSelection(db).info().providerId, "second");
      await selection.driver()(options);
      assert.equal(endpointUsed, "/second/chat/completions");
      await originalDriver(options);
      assert.equal(endpointUsed, "/v1/chat/completions");
      process.env.KICK_MODEL_PROVIDERS = "[]";
      assert.equal(modelSelection(db).info().providerId, "default");
      assert.equal(restarted.select("fixture").effort, undefined);
    } finally {
      db.raw.close();
    }
    const deltas: string[] = [];
    const streamed = await modelFromEnv()({
      system: "You are Kick.", messages: [{ role: "user", content: "Give me a draft." }], tools: {},
      signal: AbortSignal.timeout(3000), onTextDelta: (delta) => deltas.push(delta),
    });
    assert.deepEqual(deltas, ["Kick ", "draft."]);
    assert.equal(streamed.text, "Kick draft.");
    rejectStreaming = true;
    const logs = t.mock.method(console, "error", () => {});
    await assert.rejects(() => modelFromEnv()({
      system: "You are Kick.", messages: [{ role: "user", content: "Give me a draft." }], tools: {},
      signal: AbortSignal.timeout(3000), onTextDelta: () => {},
    }), /The model stream failed/);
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
