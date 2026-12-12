import assert from "node:assert/strict";
import test from "node:test";
import { filterModels } from "../components/kick/model-options.ts";

test("search stays inside one provider's list and matches both model labels and exact IDs", () => {
  const models = ["openai/one", "deepseek/flash", "qwen/max", "xiaomi/flash", "google/one", "other/chat"]
    .map(id => ({ id, label: id.endsWith("flash") ? "Fast Chat" : id, efforts: [] }));
  assert.deepEqual(filterModels(models, ""), models);
  assert.deepEqual(filterModels(models, " FAST  deepseek/flash "), [models[1]]);
  assert.deepEqual(filterModels(models, "one"), [models[0], models[4]]);
  assert.deepEqual(filterModels(models.slice(0, 3), "xiaomi"), []);
});
