import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

// Docker already filters every process. Chromium adds another filter inside
// a nested PID namespace for each renderer that serves the test navigation.
const filters = (status) => Number(status.match(/^Seccomp_filters:\s+(\d+)/m)?.[1]);
const containerFilters = filters(readFileSync("/proc/self/status", "utf8"));
let renderers = 0;
for (const pid of readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split(/[\0\s]+/);
    if (!args.includes("--type=renderer")) continue;
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    assert.match(status, /^NSpid:\s+\d+\s+\d+/m, "renderer must use a nested PID namespace");
    assert(filters(status) > containerFilters, "renderer must install its own seccomp filter");
    renderers++;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
assert(renderers > 0, "no running Chromium renderer found");
