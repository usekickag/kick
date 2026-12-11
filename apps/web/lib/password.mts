import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const options = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const format = /^scrypt-v1:([A-Za-z0-9_-]{22}):([A-Za-z0-9_-]{43})$/;
export const maxPasswordRequestBytes = 1024;

function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt-v1:${salt.toString("base64url")}:${key.toString("base64url")}`;
}

export function parsePasswordHash(value: string) {
  const parts = format.exec(value);
  if (!parts) return undefined;
  return { salt: Buffer.from(parts[1], "base64url"), key: Buffer.from(parts[2], "base64url") };
}

export async function passwordMatches(hash: NonNullable<ReturnType<typeof parsePasswordHash>>, password: string) {
  return timingSafeEqual(hash.key, await derive(password, hash.salt));
}
