// The key lives in the masked config directory; only ciphertext goes in gateway.db.
import { constants, openSync, closeSync, readFileSync, writeFileSync, mkdirSync, fstatSync, fchmodSync } from "node:fs";
import path from "node:path";
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { configDir } from "../config/paths.js";

function key(): Buffer {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const file = path.join(configDir(), "direct-oauth.key");
  let fd: number;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, randomBytes(32)); } finally { closeSync(fd); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 32) throw new Error("Direct connection encryption key is unavailable.");
    fchmodSync(fd, 0o600);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
export function sealDirect(value: unknown, binding: string): string {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(binding));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), bytes].map(part => part.toString("base64url")).join(".");
}
export function openDirect<T>(value: string, binding: string): T {
  try {
    const [iv, tag, bytes, extra] = value.split(".");
    if (!iv || !tag || !bytes || extra) throw new Error();
    const cipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
    cipher.setAAD(Buffer.from(binding)); cipher.setAuthTag(Buffer.from(tag, "base64url"));
    return JSON.parse(Buffer.concat([cipher.update(Buffer.from(bytes, "base64url")), cipher.final()]).toString("utf8")) as T;
  } catch { throw new Error("Direct connection credentials are unavailable. Reconnect your account."); }
}
