import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseEnv } from "node:util";
import { hashPassword, maxPasswordRequestBytes, parsePasswordHash } from "../apps/web/lib/password.mts";

const token = () => randomBytes(32).toString("hex");
const envFile = new URL("../.env", import.meta.url);
const [mode, usernameArg, ...extra] = process.argv.slice(2);
const setUsername = mode === "--set-username";
const rotate = mode === "--set-web-password" || mode === "--reset-web-password";
if (
  extra.length ||
  (setUsername ? !usernameArg?.trim() : usernameArg !== undefined || (mode !== undefined && !rotate))
) {
  console.error("Usage: bun run configure [--set-username <name> | --set-web-password | --reset-web-password]");
  process.exit(1);
}
const username = setUsername ? usernameArg.trim() : undefined;
let usernameValue;
if (username) {
  const quote = !username.includes("'") ? "'" : !/["$]/.test(username) ? '"' : undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in single-line .env values
  if (!quote || /[\x00-\x1f\x7f\\]/.test(username)) {
    console.error("Enter a username that can be saved on one line in .env without escaping.");
    process.exit(1);
  }
  usernameValue = quote + username + quote;
}
let current;
try {
  current = readFileSync(envFile, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const configured = parseEnv(current ?? "");
const legacy = "KICK_WEB_PASSWORD";
const hash = "KICK_WEB_PASSWORD_HASH";
const accountName = "KICK_WEB_ACCOUNT_NAME";
const stored = configured[hash]?.trim();
const previous = configured[legacy]?.trim();
const defaults = {
  KICK_API_TOKEN: token(),
  KICK_BROWSER_TOKEN: token(),
  KICK_BRIDGE_TOKEN: token(),
  KICK_VIRTUAL_TOKEN: token(),
  KICK_MODEL_PROVIDER: "compatible",
  KICK_MODEL_BASE_URL: "http://host.docker.internal:11434/v1",
  KICK_MODEL: "",
  KICK_MODEL_API_KEY: "",
  KICK_TELEGRAM_BOT_TOKEN: "",
  KICK_TELEGRAM_OWNER_ID: "",
};

function removeSetting(source, name) {
  const before = parseEnv(source);
  const entry = new RegExp(
    String.raw`^[\t ]*(?:export[\t ]+)?${name}[\t ]*=[\t ]*(?:"[^"]*"|'[^']*'|\x60[^\x60]*\x60|[^\r\n]*?)[\t ]*(?:#[^\r\n]*)?(?:\r?\n|$)`,
    "gm",
  );
  const updated = source.replace(entry, "");
  const after = parseEnv(updated);
  if (
    Object.hasOwn(after, name) ||
    Object.entries(before).some(([key, value]) => key !== name && after[key] !== value) ||
    Object.keys(after).some((key) => !Object.hasOwn(before, key))
  ) {
    throw new Error("Could not safely replace " + name + " in .env. The file was left intact.");
  }
  return updated;
}

async function promptPassword(apiToken) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error("Run --set-web-password in an interactive terminal to enter the password privately.");
  }
  const prompt = createInterface({
    input: process.stdin,
    output: new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    }),
    terminal: true,
    historySize: 0,
  });
  prompt.on("SIGINT", () => prompt.close());
  const lines = prompt[Symbol.asyncIterator]();
  try {
    process.stderr.write("New Kick password: ");
    const first = await lines.next();
    if (first.done) throw new Error("Password entry cancelled.");
    const password = first.value;
    if (!password.trim()) throw new Error("Enter a nonblank password.");
    if (password === apiToken) throw new Error("Choose a password different from your Kick API token.");
    if (Buffer.byteLength(JSON.stringify({ password })) > maxPasswordRequestBytes) {
      throw new Error("That password is too long. Choose a shorter one.");
    }
    process.stderr.write("\nConfirm new Kick password: ");
    const confirmation = await lines.next();
    if (confirmation.done) throw new Error("Password entry cancelled.");
    if (password !== confirmation.value) throw new Error("Passwords did not match. Run the command again.");
    return password;
  } finally {
    prompt.close();
    process.stderr.write("\n");
  }
}

if (stored && !parsePasswordHash(stored) && !rotate) {
  throw new Error("KICK_WEB_PASSWORD_HASH is invalid. Run bun run configure --set-web-password to replace it.");
}
const apiToken = (configured.KICK_API_TOKEN ?? defaults.KICK_API_TOKEN).trim();
const chosen =
  mode === "--set-web-password"
    ? await promptPassword(apiToken).catch((error) => {
        console.error(error.message);
        process.exit(1);
      })
    : undefined;
const reuseLegacy = !rotate && previous?.length >= 24 && previous !== apiToken;
const generated = !chosen && (rotate || (!stored && !reuseLegacy)) ? token() : undefined;
const nextHash = stored && !rotate ? stored : await hashPassword(chosen ?? generated ?? previous);
let next = current ?? "";
if (Object.hasOwn(configured, legacy)) next = removeSetting(next, legacy);
if (Object.hasOwn(configured, hash) && (!stored || rotate)) next = removeSetting(next, hash);
if (usernameValue !== undefined && configured[accountName] !== username) {
  next = removeSetting(next, accountName);
}

const settings = parseEnv(next);
const missing = Object.entries({ ...defaults, [hash]: nextHash, [accountName]: usernameValue }).filter(
  ([name, value]) => value !== undefined && !Object.hasOwn(settings, name),
);
if (missing.length) {
  const newline = next.includes("\r\n") ? "\r\n" : "\n";
  if (next && !next.endsWith("\n")) next += newline;
  next += missing.map(([name, value]) => name + "=" + value + newline).join("");
}

if (current === undefined) {
  writeFileSync(envFile, next, { flag: "wx", mode: 0o600 });
  console.log("Created .env. Set KICK_MODEL and configure your provider before starting Kick.");
} else if (current !== next) {
  const temp = new URL(`../.env.${randomBytes(8).toString("hex")}.tmp`, import.meta.url);
  writeFileSync(temp, next, { flag: "wx", mode: 0o600 });
  try {
    if (readFileSync(envFile, "utf8") !== current) throw new Error(".env changed during setup. Run configure again.");
    renameSync(temp, envFile);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  if (reuseLegacy && !stored) console.log("Migrated your existing browser password to a hash in .env.");
  else console.log("Updated .env.");
} else {
  console.log(".env already has the setup settings.");
}

if (generated) console.log("Save this browser password in your password manager:\n" + generated);
if (chosen) console.log("Saved your new Kick password hash. Run bun run restart to apply it.");
if (usernameValue !== undefined) console.log("Saved your Kick username. Run bun run restart to apply it.");
