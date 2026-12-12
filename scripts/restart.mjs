import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { httpReady, startDirect, startVirtual } from "./start-services.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const preview = join(root, ".kick", "run-ui-preview.mjs");
const pidFile = join(root, ".kick", "ui-preview.pid");
const startOnly = process.argv.includes("--start");

async function optionalFile(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function ownsPort(pid, port) {
  const listeners = execFileSync("netstat.exe", ["-ano", "-p", "tcp"], { encoding: "utf8" });
  return listeners.split(/\r?\n/).some((line) => {
    const [protocol, local, , state, owner] = line.trim().split(/\s+/);
    return protocol === "TCP" && local === `127.0.0.1:${port}` && state === "LISTENING" && Number(owner) === pid;
  });
}

async function until(check, timeout, message) {
  const deadline = Date.now() + timeout;
  do {
    if (await check()) return;
    await sleep(200);
  } while (Date.now() < deadline);
  throw new Error(message);
}

async function startNative(settings) {
  const port = Number(process.env.KICK_PREVIEW_PORT || settings.KICK_PREVIEW_PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("KICK_PREVIEW_PORT must be a valid port.");
  const address = `http://127.0.0.1:${port}`;

  await startVirtual(root, settings, until);
  await startNativeWeb(port, address);
  await startDirect(root, settings, address, until);
  console.log(`Kick is ready. ${address}/sign-in`);
}

async function startNativeWeb(port, address) {
  const saved = (await optionalFile(pidFile)).trim();
  const pid = Number(saved);
  if (saved && (!/^\d+$/.test(saved) || !Number.isSafeInteger(pid) || pid <= 0)) {
    throw new Error("The local preview PID file is invalid.");
  }
  if (pid && alive(pid)) {
    if (!ownsPort(pid, port)) throw new Error(`The saved preview process does not own port ${port}.`);
    const executable = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).Path`],
      { encoding: "utf8" },
    ).trim();
    if (executable.toLowerCase() !== process.execPath.toLowerCase()) {
      throw new Error("The saved preview process is running a different executable.");
    }
    if (startOnly) return;
    process.kill(pid);
    await until(() => !alive(pid), 5_000, "The old preview did not exit.");
  }

  const log = await open(join(root, ".kick", "ui-preview.stdout.log"), "w");
  const errors = await open(join(root, ".kick", "ui-preview.stderr.log"), "w").catch(async (error) => {
    await log.close();
    throw error;
  });
  try {
    const child = spawn(process.execPath, [preview], {
      cwd: root,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log.fd, errors.fd],
    });
    await once(child, "spawn");
    try {
      await until(
        async () => {
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error("The preview exited during startup. Check .kick/ui-preview.stderr.log.");
          }
          const response = await fetch(`${address}/api/session`, { signal: AbortSignal.timeout(1_000) }).catch(
            () => undefined,
          );
          return response?.ok && (await response.json()).authenticated === false && ownsPort(child.pid, port);
        },
        15_000,
        "The preview did not become ready. Check .kick/ui-preview.stderr.log.",
      );
      await until(() => httpReady(`${address}/api/kick/health`), 5_000, "The Kick worker did not become ready.");
      await writeFile(pidFile, `${child.pid}\n`);
    } catch (error) {
      child.kill();
      throw error;
    }
    child.unref();
  } finally {
    await Promise.all([log.close(), errors.close()]);
  }
}

function compose(...args) {
  const result = spawnSync("docker", ["compose", ...args], { cwd: root, stdio: "inherit" });
  if (result.error?.code === "ENOENT") throw new Error("Docker is required to start the Compose installation.");
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Docker Compose could not start Kick.");
}

try {
  const settings = parseEnv(await optionalFile(join(root, ".env")));
  if (process.platform === "win32" && existsSync(preview)) {
    await startNative(settings);
  } else {
    compose("up", "-d", ...(startOnly ? ["--build"] : []));
    if (!startOnly) compose("up", "-d", "--force-recreate", "--no-deps", "web");
    const address = "http://127.0.0.1:3000";
    await until(() => httpReady(`${address}/api/kick/health`), 30_000, "The Kick worker did not become ready.");
    await startDirect(root, settings, address, until);
    console.log(`Kick is ready. ${address}/sign-in`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
