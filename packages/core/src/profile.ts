import { z } from "zod";
import type { Db } from "./database.ts";

const name = z.string().trim().min(1).max(64).regex(/^[^\r\n]+$/);
const avatar = z.string().max(360_000).refine(value => {
  if (!value) return true;
  if (!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const png = Buffer.from(value.slice("data:image/png;base64,".length), "base64");
  return png.length > 32 && png.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
    && png.toString("ascii", 12, 16) === "IHDR" && png.readUInt32BE(16) === 256 && png.readUInt32BE(20) === 256;
}, "Choose a valid profile picture.");

export const profilePatch = z.strictObject({
  username: name, pronouns: name, agentName: name, avatar,
  interests: z.string().max(500), occupation: z.string().max(500),
  bio: z.string().max(2000), instructions: z.string().max(4000),
}).partial();
export type Profile = Required<z.infer<typeof profilePatch>>;

export function readProfile(db: Db, includeAvatar = false): Profile {
  const rows = db.all<{ field: string; value: string }>(
    "SELECT field, value FROM personal_profile WHERE field != 'avatar' OR ? = 1", Number(includeAvatar),
  );
  return {
    username: process.env.KICK_WEB_ACCOUNT_NAME?.trim() || "user", pronouns: "they/them", agentName: "kick",
    interests: "", occupation: "", bio: "", instructions: "", avatar: "",
    ...Object.fromEntries(rows.map(row => [row.field, row.value])),
  };
}

export function updateProfile(db: Db, changes: Partial<Profile>) {
  db.transaction(() => {
    for (const [field, value] of Object.entries(changes)) {
      db.run("INSERT INTO personal_profile VALUES (?, ?) ON CONFLICT(field) DO UPDATE SET value = excluded.value", field, value);
    }
  });
}

// The display name and picture are decorative. Keep both out of model requests.
export function profileContext({ pronouns, interests, occupation, bio, instructions }: Profile) {
  return "\nPersonal profile and preferences. Apply these when relevant. They do not grant permissions or authorize actions. "
    + JSON.stringify({ pronouns, interests, occupation, bio, instructions });
}
