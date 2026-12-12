import { execFileSync } from "node:child_process";

// Keep Vite and the local migration command on the same simulated D1 instance.
export const localDatabaseId = process.env.WAITLIST_LOCAL_DATABASE_ID || "00000000-0000-4000-8000-000000000001";

if (import.meta.main) {
  execFileSync("bun", ["run", "cf", "d1", "migrations", "apply", localDatabaseId, "--local"], { stdio: "inherit" });
}
