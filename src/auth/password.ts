import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(argon2);

// The least that OWASP recommends for argon2id. The numbers are stored with each hash, so they can grow later.
const COST = { memory: 19456, passes: 2, parallelism: 1 };
const LEAST_LENGTH = 12;

// Keyboards can write the same Thai or accented letter in more than one way.
const messageOf = (password: string) => password.normalize("NFKC");
const encode = (bytes: Buffer) => bytes.toString("base64").replaceAll("=", "");

/** Hashes a new password in the usual text form, $argon2id$v=19$m=...,t=...,p=...$salt$hash. */
export async function hashPassword(password: string): Promise<string> {
  if (messageOf(password).length < LEAST_LENGTH) throw new Error(`A password must have at least ${LEAST_LENGTH} characters`);
  const nonce = randomBytes(16);
  const hash = await derive("argon2id", { message: messageOf(password), nonce, tagLength: 32, ...COST });
  return `$argon2id$v=19$m=${COST.memory},t=${COST.passes},p=${COST.parallelism}$${encode(nonce)}$${encode(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(stored);
  if (!parts) throw new Error("A stored password has an unknown form");
  const [memory, passes, parallelism] = parts.slice(1, 4).map(Number);
  const expected = Buffer.from(parts[5]!, "base64");
  const hash = await derive("argon2id", {
    message: messageOf(password), nonce: Buffer.from(parts[4]!, "base64"), tagLength: expected.length,
    memory: memory!, passes: passes!, parallelism: parallelism!,
  });
  return timingSafeEqual(hash, expected);
}
