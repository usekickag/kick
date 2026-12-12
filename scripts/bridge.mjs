import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

let config = {};
try {
  config = parseEnv(readFileSync(new URL("../.env", import.meta.url), "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const token = process.env.KICK_BRIDGE_TOKEN ?? config.KICK_BRIDGE_TOKEN;
if (!token || token.length < 24) {
  console.error("Run bun run configure to set up KICK_BRIDGE_TOKEN in .env.");
  process.exit(1);
}
const url = process.env.KICK_BRIDGE_URL ?? config.KICK_BRIDGE_URL;
const env = { ...process.env, KICK_BRIDGE_TOKEN: token };
if (url) env.KICK_BRIDGE_URL = url;
const manifest = fileURLToPath(new URL("../bridge/Cargo.toml", import.meta.url));
const bridge = spawn("cargo", ["run", "--locked", "--manifest-path", manifest], {
  env,
  stdio: "inherit",
});
bridge.on("error", (error) => {
  console.error(
    error.code === "ENOENT" ? "Install Rust and add cargo to your PATH." : "Could not start the Direct bridge.",
  );
  process.exitCode = 1;
});
bridge.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
