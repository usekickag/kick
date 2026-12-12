import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, readlink, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export async function httpReady(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000), redirect: "error" });
    return response.ok && (await response.json()).ok === true;
  } catch {
    return false;
  }
}

async function launch(root, name, executable, args, env = process.env) {
  const state = join(root, ".kick");
  await mkdir(state, { recursive: true });
  const log = await open(join(state, `${name}.log`), "a");
  try {
    const child = spawn(executable, args, {
      cwd: root,
      env,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log.fd, log.fd],
    });
    await once(child, "spawn");
    child.unref();
    return child;
  } finally {
    await log.close();
  }
}

export async function startVirtual(root, settings, until) {
  const distro = process.env.KICK_VIRTUAL_WSL_DISTRO ?? settings.KICK_VIRTUAL_WSL_DISTRO;
  if (process.platform !== "win32" || !distro) return;
  const endpoint = process.env.KICK_VIRTUAL_URL ?? settings.KICK_VIRTUAL_URL;
  if (endpoint !== "http://127.0.0.1:4312") throw new Error("The WSL Virtual service uses http://127.0.0.1:4312.");
  const ready = () => httpReady(`${endpoint}/health`);
  if (await ready()) return;

  const child = await launch(root, "virtual-wsl", "wsl.exe", [
    "--distribution",
    distro,
    "--user",
    "root",
    "--cd",
    resolve(root),
    "--exec",
    "sh",
    "docker/virtual-wsl.sh",
  ]);
  await writeFile(join(root, ".kick", "virtual-wsl.pid"), `${child.pid}\n`);
  await until(
    async () => {
      if (child.exitCode !== null) throw new Error("WSL Virtual stopped during startup. Check .kick/virtual-wsl.log.");
      return ready();
    },
    20_000,
    "WSL Virtual did not become ready. Check .kick/virtual-wsl.log.",
  );
}

async function runningBridge(pidFile, binaries) {
  const pid = Number(
    await readFile(pidFile, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    }),
  );
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    if (process.platform === "win32") {
      const path = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).Path`],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      return binaries.some((binary) => binary.toLowerCase() === path.toLowerCase());
    }
    const path =
      process.platform === "linux"
        ? await readlink(`/proc/${pid}/exe`)
        : execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
    return binaries.includes(path);
  } catch {
    return false;
  }
}

export async function startDirect(root, settings, webAddress, until) {
  const token = process.env.KICK_BRIDGE_TOKEN ?? settings.KICK_BRIDGE_TOKEN;
  if (!token || token.length < 24) throw new Error("Run bun run configure to set up the Direct bridge token.");
  const file = process.platform === "win32" ? "kick-bridge.exe" : "kick-bridge";
  const debug = join(root, "bridge", "target", "debug", file);
  const release = join(root, "bridge", "target", "release", file);
  const pidFile = join(root, ".kick", "direct-bridge.pid");
  if (!(await runningBridge(pidFile, [debug, release]))) {
    const sources = await Promise.all(
      ["Cargo.toml", "Cargo.lock", "src/main.rs"].map((path) => stat(join(root, "bridge", path))),
    );
    const sourceChanged = Math.max(...sources.map((item) => item.mtimeMs));
    const candidates = await Promise.all(
      [debug, release].map(async (path) => ({
        path,
        changed: (await stat(path).catch(() => undefined))?.mtimeMs ?? 0,
      })),
    );
    const current = candidates.find(({ changed }) => changed >= sourceChanged);
    const binary = current?.path ?? debug;
    if (!current) {
      const build = spawnSync("cargo", ["build", "--locked", "--manifest-path", join(root, "bridge", "Cargo.toml")], {
        cwd: root,
        stdio: "inherit",
      });
      if (build.error?.code === "ENOENT") throw new Error("Install Rust and add cargo to your PATH to start Direct.");
      if (build.error || build.status !== 0 || !existsSync(binary))
        throw new Error("The Direct bridge could not be built.");
    }
    const url = process.env.KICK_BRIDGE_URL ?? settings.KICK_BRIDGE_URL ?? `${webAddress}/api/kick`;
    const child = await launch(root, "direct-bridge", binary, [], {
      ...process.env,
      KICK_BRIDGE_TOKEN: token,
      KICK_BRIDGE_URL: url,
    });
    await writeFile(pidFile, `${child.pid}\n`);
  }

  await until(
    async () => {
      const response = await fetch(`${webAddress}/api/kick/health`, {
        signal: AbortSignal.timeout(1_000),
        redirect: "error",
      }).catch(() => undefined);
      return response?.ok && (await response.json()).bridgeOnline === true;
    },
    8_000,
    "Direct did not connect. Check .kick/direct-bridge.log.",
  );
}
