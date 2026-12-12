import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { normalizeEmail } from "../email";
import { toCsv } from "../scripts/export.mjs";
import worker from "../worker/index";

const migration = readFileSync(new URL("../migrations/0001_waitlist.sql", import.meta.url), "utf8");
const originalFetch = globalThis.fetch;
const valid = { success: true, hostname: "kick.example", action: "waitlist" };
const signup = { email: "  User+early@Example.com ", token: "test-token" };

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function fixture() {
  const db = new Database(":memory:");
  db.exec(migration);
  const env = {
    DB: { prepare: (sql: string) => ({ bind: (email: string) => ({ run: () => db.run(sql, email) }) }) },
    SIGNUPS: { limit: async () => ({ success: true }) },
    TURNSTILE_HOSTNAMES: "kick.example",
    TURNSTILE_SECRET: "test-secret",
  };
  function post(payload: unknown) {
    const body = JSON.stringify(payload);
    return worker.fetch(
      new Request("https://kick.example/api/waitlist", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
        body,
      }),
      env,
    );
  }
  return { db, env, post, rows: () => db.query("SELECT * FROM waitlist").all() };
}

test("validates and normalizes without removing aliases", () => {
  expect(normalizeEmail(signup.email)).toBe("user+early@example.com");
  for (const value of [
    null,
    1,
    [],
    "",
    "a@b",
    "a..b@example.com",
    "x@-a.org",
    "a@b.com\nx",
    `${"a".repeat(65)}@example.com`,
  ]) {
    expect(normalizeEmail(value)).toBeNull();
  }
});

test("new and duplicate signups have identical empty responses and store only the email", async () => {
  const { db, post, rows } = fixture();
  globalThis.fetch = async (url, init) => {
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(init?.body.toString()).toBe("secret=test-secret&response=test-token");
    return Response.json(valid);
  };
  const responses = await Promise.all([post(signup), post({ ...signup, email: "user+early@example.com" })]);
  for (const response of responses) {
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  }
  expect(rows()).toEqual([{ email: "user+early@example.com" }]);
  db.close();
});

test("rejects malformed, oversized, unverified, replayed and throttled requests before storage", async () => {
  const { db, env, post, rows } = fixture();
  expect((await post({ email: "invalid" })).status).toBe(400);
  expect((await post({ ...signup, extra: "x".repeat(4096) })).status).toBe(413);
  expect((await post({ email: signup.email })).status).toBe(403);
  for (const result of [{ ...valid, action: "login" }, { ...valid, hostname: "other.example" }, { success: false }]) {
    globalThis.fetch = async () => Response.json(result);
    expect((await post(signup)).status).toBe(403);
  }
  globalThis.fetch = async () => Response.json(valid);
  env.TURNSTILE_HOSTNAMES = "";
  expect((await post(signup)).status).toBe(403);
  env.SIGNUPS.limit = async () => ({ success: false });
  expect((await post(signup)).status).toBe(429);
  expect(rows()).toEqual([]);
  db.close();
});

test("the public endpoint cannot list signups", async () => {
  const { env, db } = fixture();
  const response = await worker.fetch(new Request("https://kick.example/api/waitlist"), env);
  expect(response.status).toBe(405);
  db.close();
});

test("export contains one column and neutralizes spreadsheet formulas", () => {
  expect(toCsv([{ email: "user@example.com" }, { email: "=test@example.org" }])).toBe(
    'email\r\n"user@example.com"\r\n"\'=test@example.org"\r\n',
  );
  expect(() => toCsv([{ email: "untrusted\nrow" }])).toThrow();
});
