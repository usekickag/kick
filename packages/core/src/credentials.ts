import { readFileSync } from "node:fs";

export function secret(name: string) {
  const file = process.env[name + "_FILE"]?.trim();
  if (!file) return process.env[name]?.trim() || undefined;
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch (error) {
    // Compose can omit the mount for a secret whose configured value is empty.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Cannot read " + name + "_FILE");
  }
}

export function requiredSecret(name: string) {
  const value = secret(name);
  if (!value) throw new Error("Configure " + name + " in .env or supply " + name + "_FILE");
  return value;
}
