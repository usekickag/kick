import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, realpath, readdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { chromium } from "playwright";
import type { BrowserContext, Page } from "playwright";
import { z } from "zod";
import { requiredSecret } from "./credentials.ts";
import { errorResponse, HttpError, readBody, readJson, requireBearer, send } from "./http.ts";
import { virtualInput } from "./tools.ts";

const workspace = resolve(process.env.KICK_VIRTUAL_WORKSPACE ?? "/kick-data/workspace");
const token = requiredSecret("KICK_VIRTUAL_TOKEN");
await mkdir(workspace, { recursive: true });
const root = await realpath(workspace);
const pages = new Map<string, Promise<Page>>();
let context: Promise<BrowserContext> | undefined;

function isWithin(path: string) {
  const suffix = relative(root, path);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

async function target(requested: string, mayCreate = false) {
  if (
    isAbsolute(requested) ||
    requested.includes("\\") ||
    requested.includes("\0") ||
    requested.split("/").includes("..")
  )
    throw new HttpError(400, "Use a relative workspace path");
  const path = resolve(root, requested);
  if (!isWithin(path)) throw new HttpError(400, "Path is outside the workspace");
  let probe = root;
  for (const name of relative(root, path).split(sep).filter(Boolean)) {
    probe = resolve(probe, name);
    try {
      if ((await lstat(probe)).isSymbolicLink())
        throw new HttpError(403, "Symbolic links cannot be used as workspace paths");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!mayCreate) throw new HttpError(404, "Workspace path not found");
    }
  }
  return path;
}

async function ensureParent(requested: string) {
  const path = await target(requested, true);
  await mkdir(dirname(path), { recursive: true });
  return target(requested, true);
}

function browser() {
  context ??= chromium
    .launchPersistentContext(resolve(root, "../browser"), {
      executablePath: process.env.KICK_VIRTUAL_BROWSER_PATH?.trim() || undefined,
      headless: !process.env.DISPLAY,
      chromiumSandbox: true,
      acceptDownloads: false,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DISPLAY: process.env.DISPLAY,
        LANG: "C.UTF-8",
      },
    })
    .then((active) => {
      active.setDefaultTimeout(12_000);
      active.setDefaultNavigationTimeout(18_000);
      active.on("close", () => {
        context = undefined;
        pages.clear();
      });
      return active;
    })
    .catch((error: unknown) => {
      context = undefined;
      throw error;
    });
  return context;
}

function pageFor(runId: string) {
  const existing = pages.get(runId);
  if (existing) return existing;
  const page = browser()
    .then((active) => active.newPage())
    .catch((error: unknown) => {
      if (pages.get(runId) === page) pages.delete(runId);
      throw error;
    });
  pages.set(runId, page);
  return page;
}

async function closePage(runId: string) {
  const page = pages.get(runId);
  pages.delete(runId);
  if (page) await page.then((item) => item.close()).catch(() => {});
}

async function pageOverview(page: Page) {
  const url = page.url();
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    throw new HttpError(409, "Open an HTTP(S) page first");
  }
  const info = await page.evaluate(() => ({
    text: (document.body?.innerText ?? "").slice(0, 20_000),
    controls: [...document.querySelectorAll("a[href],button,input,textarea,select")].slice(0, 60).map((node) => ({
      tag: node.tagName.toLowerCase(),
      id: node.getAttribute("id"),
      name: node.getAttribute("name"),
      label: (node.getAttribute("aria-label") ?? node.getAttribute("placeholder") ?? node.textContent ?? "")
        .trim()
        .slice(0, 150),
      href: node.getAttribute("href"),
    })),
  }));
  return { url, title: await page.title(), ...info };
}

async function shell(script: string, cwd: string, signal: AbortSignal) {
  return new Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }>(
    (resolveRun, reject) => {
      signal.throwIfAborted();
      const child = spawn("/bin/sh", ["-c", script], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        env: { PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, LANG: "C.UTF-8" },
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const terminate = () => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* The process group has exited. */
        }
      };
      const timeout = setTimeout(() => {
        timedOut = true;
        terminate();
      }, 30_000);
      signal.addEventListener("abort", terminate, { once: true });
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout = (stdout + chunk).slice(0, 32_000);
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(0, 32_000);
      });
      child.on("error", reject);
      child.on("close", (exitCode) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", terminate);
        resolveRun({ stdout, stderr, exitCode, timedOut });
      });
    },
  );
}

const command = z.object({ runId: z.uuid(), input: virtualInput });

async function useTool(runId: string, input: z.infer<typeof virtualInput>, signal: AbortSignal) {
  signal.throwIfAborted();
  async function activePage() {
    const page = await pageFor(runId);
    signal.throwIfAborted();
    return page;
  }
  switch (input.action) {
    case "list": {
      const entries = await readdir(await target(input.path ?? "."), { withFileTypes: true });
      return { entries: entries.slice(0, 150).map((entry) => ({ name: entry.name, directory: entry.isDirectory() })) };
    }
    case "read": {
      const handle = await open(await target(input.path), "r");
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw new HttpError(400, "Choose a regular file");
        const buffer = Buffer.alloc(Math.min(info.size, 64_000));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return {
          path: input.path,
          text: buffer.subarray(0, bytesRead).toString("utf8"),
          truncated: info.size > bytesRead,
        };
      } finally {
        await handle.close();
      }
    }
    case "write":
      await writeFile(await ensureParent(input.path), input.text, "utf8");
      return { path: input.path, artifact: true };
    case "shell":
      return shell(input.script, await target(input.cwd ?? "."), signal);
    case "navigate": {
      const page = await activePage();
      await page.goto(input.url, { waitUntil: "domcontentloaded" });
      return pageOverview(page);
    }
    case "page":
      return pageOverview(await activePage());
    case "click": {
      const page = await activePage();
      await page.locator(input.selector).click();
      return pageOverview(page);
    }
    case "fill": {
      const page = await activePage();
      await page.locator(input.selector).fill(input.text);
      return { filled: true };
    }
    case "screenshot": {
      const path = await ensureParent(input.path);
      const page = await activePage();
      await page.screenshot({ path, type: "png" });
      return { path: input.path, artifact: true };
    }
  }
}

const server = createServer(
  (req, res) =>
    void (async () => {
      const url = new URL(req.url ?? "/", "http://virtual");
      if (url.pathname === "/health") {
        send(res, 200, { ok: true });
        return;
      }
      requireBearer(req, token);
      if (req.method === "PUT" && url.pathname === "/artifact") {
        const path = url.searchParams.get("path");
        if (!path) throw new HttpError(400, "A relative artifact path is required");
        const buffer = await readBody(req, 16 * 1024 * 1024);
        await writeFile(await ensureParent(path), buffer);
        send(res, 201, { path, size: buffer.length });
        return;
      }
      if (req.method === "GET" && url.pathname === "/artifact") {
        const file = await target(url.searchParams.get("path") ?? "");
        const info = await stat(file);
        if (!info.isFile() || info.size > 50 * 1024 * 1024) throw new HttpError(400, "Artifact is unavailable");
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": info.size,
          "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(basename(file)),
          "x-content-type-options": "nosniff",
        });
        const stream = createReadStream(file);
        stream.on("error", () => res.destroy());
        res.on("close", () => stream.destroy());
        stream.pipe(res);
        return;
      }
      if (req.method === "POST" && url.pathname === "/session/close") {
        const { runId } = z.object({ runId: z.uuid() }).parse(await readJson(req));
        await closePage(runId);
        send(res, 200, { ok: true });
        return;
      }
      if (req.method !== "POST" || url.pathname !== "/tool") throw new HttpError(404, "Unknown Virtual route");
      const parsed = command.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, "Invalid Virtual tool arguments");
      const controller = new AbortController();
      res.on("close", () => {
        if (res.writableFinished) return;
        controller.abort();
        void closePage(parsed.data.runId);
      });
      if (res.destroyed) return;
      const result = await useTool(parsed.data.runId, parsed.data.input, controller.signal);
      send(res, 200, result);
    })().catch((error: unknown) => errorResponse(res, error)),
);

server.listen(Number(process.env.KICK_VIRTUAL_PORT ?? 4312), process.env.KICK_VIRTUAL_BIND ?? "127.0.0.1");
