import { writeFileSync } from "node:fs";
import { $ } from "bun";
import { normalizeEmail } from "../email.ts";

// Keep the read path off the public Worker. The operator authenticates via cf.
export function toCsv(rows) {
  const lines = rows.map(({ email }) => {
    if (!email || normalizeEmail(email) !== email) throw new Error("Unexpected waitlist row");
    // Spreadsheet apps can evaluate cells beginning with formula characters.
    return /^[=+@-]/.test(email) ? `"'${email}"` : `"${email}"`;
  });
  return ["email", ...lines, ""].join("\r\n");
}

if (import.meta.main) {
  const id = process.env.WAITLIST_DATABASE_ID;
  if (!id) throw new Error("Set WAITLIST_DATABASE_ID before exporting");
  const result = await $`cf d1 query ${id} --sql "SELECT email FROM waitlist ORDER BY email"`.quiet().json();
  const [query] = result.result ?? result;
  if (!query?.success || !Array.isArray(query.results)) throw new Error("Could not read the waitlist");
  const path = `waitlist-${Date.now()}.csv`;
  writeFileSync(path, toCsv(query.results), { flag: "wx", mode: 0o600 });
  console.log(`Exported ${query.results.length} addresses to ${path}`);
}
