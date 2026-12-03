import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// A guess matches one of three accepted codes out of a million, so ten failures a day leave a
// persistent guesser about a 1% chance over a year.
const maxFailures = 10;
const schema =
  "CREATE TABLE IF NOT EXISTS enrollment(seed BLOB NOT NULL); CREATE TABLE IF NOT EXISTS used(step INTEGER PRIMARY KEY); CREATE TABLE IF NOT EXISTS failures(at INTEGER NOT NULL)";

class RequestError extends Error {}
function fail(message: string): never {
  throw new RequestError(message);
}

async function request() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 128 * 1024) fail("Request too large");
    chunks.push(chunk);
    const end = chunk.indexOf(10);
    if (end < 0) continue;
    if (end !== chunk.length - 1) fail("Expected one request");
    try {
      const raw: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      );
      if (raw && typeof raw === "object" && !Array.isArray(raw))
        return raw as Record<string, unknown>;
    } catch {}
    fail("Invalid request");
  }
  fail("Expected a newline");
}

function base32(seed: Buffer) {
  const bits = [...seed].map((byte) => byte.toString(2).padStart(8, "0")).join("");
  return bits
    .match(/.{5}/g)!
    .map((group) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(group, 2)])
    .join("");
}

function authorize(db: DatabaseSync, code: string) {
  db.exec("BEGIN IMMEDIATE");
  const now =
    process.env.VAULT_TEST === "1"
      ? Number(process.env.VAULT_TEST_TIME)
      : Math.floor(Date.now() / 1000);
  const seed = db.prepare("SELECT seed FROM enrollment").get()?.seed;
  if (!(seed instanceof Uint8Array) || seed.length !== 20) fail("Vault needs enrollment");
  db.prepare("DELETE FROM failures WHERE at <= ?").run(now - 86400);
  if (Number(db.prepare("SELECT count(*) AS n FROM failures").get()?.n) >= maxFailures)
    fail("Too many wrong codes in the last 24 hours. Try again later.");
  const matches: number[] = [];
  for (const offset of [-1, 0, 1]) {
    const step = Math.floor(now / 30) + offset;
    if (step < 0) continue;
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = createHmac("sha1", seed).update(counter).digest();
    const number = (digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1000000;
    if (timingSafeEqual(Buffer.from(number.toString().padStart(6, "0")), Buffer.from(code)))
      matches.push(step);
  }
  if (
    !matches.length ||
    matches.some((step) => db.prepare("SELECT 1 FROM used WHERE step=?").get(step))
  ) {
    db.prepare("INSERT INTO failures VALUES (?)").run(now);
    db.exec("COMMIT");
    fail("Invalid or used code");
  }
  for (const step of matches) db.prepare("INSERT INTO used VALUES (?)").run(step);
  db.exec("COMMIT");
}

function serve(db: DatabaseSync, dir: string, data: Record<string, unknown>) {
  const { op, name, code, value } = data;
  const count = Object.keys(data).length;
  // Names are not secret: an agent has to know what it can ask for.
  if (op === "list" && count === 1)
    return {
      names: readdirSync(dir)
        .filter((entry) => !entry.startsWith("."))
        .toSorted(),
    };
  if (
    count !==
    new Map<unknown, number>([
      ["check", 2],
      ["get", 3],
      ["delete", 3],
      ["set", 4],
    ]).get(op)
  )
    fail("Invalid request");
  if (
    op !== "check" &&
    (typeof name !== "string" || name.length > 128 || !/^[a-z0-9][a-z0-9-]*$/.test(name))
  )
    fail("Invalid name");
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) fail("Expected a six-digit code");
  if (op === "set" && (typeof value !== "string" || Buffer.byteLength(value) > 16384))
    fail("Invalid value (maximum 16384 bytes)");
  authorize(db, code);
  if (op === "check") return { ok: true };
  const path = join(dir, String(name));
  if (op === "set" && typeof value === "string") {
    const temp = join(dir, "." + randomUUID());
    try {
      writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  } else {
    try {
      if (op === "get") {
        const stored: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (typeof stored !== "string") fail("Invalid stored value");
        return { value: stored };
      }
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") fail("Secret does not exist");
      throw error;
    }
  }
  return { ok: true };
}

async function main() {
  process.umask(0o077);
  const dir = process.env.STATE_DIRECTORY;
  if (!dir) fail("STATE_DIRECTORY is required");
  chmodSync(dir, 0o700);
  const secrets = join(dir, "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  const [cmd, ...args] = process.argv.slice(2);
  const data = cmd === "serve" && !args.length ? await request() : undefined;
  const db = new DatabaseSync(join(dir, "auth.db"), { timeout: 5000 });
  try {
    db.exec(schema);
    if (data) {
      console.log(JSON.stringify(serve(db, secrets, data)));
    } else if (
      cmd === "enroll" &&
      (!args.length || (args.length === 1 && args[0] === "--replace"))
    ) {
      db.exec("BEGIN IMMEDIATE");
      if (!args.length && db.prepare("SELECT 1 FROM enrollment").get()) fail("Already enrolled");
      const seed = randomBytes(20);
      db.exec("DELETE FROM enrollment; DELETE FROM used; DELETE FROM failures");
      db.prepare("INSERT INTO enrollment VALUES (?)").run(seed);
      db.exec("COMMIT");
      console.log(
        "otpauth://totp/Personal%20Agent:Vault?issuer=Personal%20Agent&secret=" + base32(seed),
      );
    } else fail("Usage: vault.ts serve | enroll [--replace]");
  } finally {
    db.close();
  }
}
main().catch((error) => {
  const message = error instanceof RequestError ? error.message : "Vault unavailable";
  if (process.argv[2] === "serve") console.log(JSON.stringify({ error: message }));
  else {
    console.error(message);
    process.exitCode = 1;
  }
});
