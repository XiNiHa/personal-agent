import { createHash } from "node:crypto";
import { chmod, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import * as v from "valibot";
import { parse } from "./parse.ts";
import { readSecret } from "./secrets.ts";
import { writeStateFile } from "./workspace.ts";

export const origin = "https://openapi.koreainvestment.com:9443";
const nonempty = v.pipe(v.string(), v.nonEmpty());
export type Credentials = { appkey: string; appsecret: string; cano: string; product: string };

async function decrypt(root: string, persona: string, name: string): Promise<Credentials> {
  const read = async (suffix: string) =>
    parse(
      nonempty,
      (await readSecret(root, persona, "kis-" + name + "-" + suffix)).toString().trim(),
      "KIS secret",
    );
  try {
    const [appkey, appsecret, raw] = await Promise.all(
      ["app-key", "app-secret", "account"].map(read),
    );
    const account = parse(v.pipe(v.string(), v.regex(/^\d{8}-?\d{2}$/)), raw, "account");
    return { appkey, appsecret, cano: account.slice(0, 8), product: account.slice(-2) };
  } catch {
    throw new Error("Could not read KIS credentials");
  }
}

const recent = new Map<string, { at: number; value: Promise<Credentials> }>();
export function credentials(root: string, persona: string, name: string) {
  const key = JSON.stringify([root, persona, name]);
  const hit = recent.get(key);
  if (hit && Date.now() - hit.at < 300_000) return hit.value;
  const value = decrypt(root, persona, name);
  recent.set(key, { at: Date.now(), value });
  value.catch(() => {
    if (recent.get(key)?.value === value) recent.delete(key);
  });
  return value;
}

export function checkVisible(text: string, auth: Credentials, tokens: Iterable<string>) {
  for (const secret of [auth.appkey, auth.appsecret, auth.cano, ...tokens])
    if (text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1)))
      throw new Error("KIS returned sensitive data");
}

const stored = v.object({ token: nonempty, expires: v.pipe(v.number(), v.finite()) });
const grant = v.object({
  access_token: nonempty,
  expires_in: v.pipe(
    v.union([v.number(), v.pipe(v.string(), v.regex(/^\d+$/), v.transform(Number))]),
    v.integer(),
    v.gtValue(0),
  ),
});
const refusal = v.object({ error_code: v.pipe(v.string(), v.regex(/^[A-Z0-9]{1,16}$/)) });
const pending = new Map<string, Promise<string>>();

export async function accessToken(
  dir: string,
  auth: Credentials,
  send = fetch,
  rejected?: string,
): Promise<string> {
  const key = createHash("sha256").update(auth.appkey).digest("hex");
  const path = join(dir, key);

  async function cached() {
    try {
      const file = await open(path, rejected ? "r+" : "r");
      try {
        const entry = parse(stored, JSON.parse(await file.readFile("utf8")), "cached token");
        // Invalidate only the inode we read: another session may have replaced the path.
        if (entry.token === rejected) await file.truncate(0);
        else if (entry.expires > Date.now() + 60_000) return entry.token;
      } finally {
        await file.close();
      }
    } catch {
      /* A missing or damaged cache can be replaced. */
    }
  }
  async function load() {
    const hit = await cached();
    if (hit) return hit;
    let failure = "";
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      const response = await send(origin + "/oauth2/tokenP", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          appkey: auth.appkey,
          appsecret: auth.appsecret,
        }),
      });
      const reply: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        failure = ` (HTTP ${response.status}${v.is(refusal, reply) ? " " + reply.error_code : ""})`;
        throw new Error(failure);
      }
      const { access_token, expires_in } = parse(grant, reply, "token grant");
      await writeStateFile(path, { token: access_token, expires: Date.now() + expires_in * 1000 });
      return access_token;
    } catch {
      const replacement = await cached();
      if (replacement) return replacement;
      throw new Error("KIS token issuance failed" + failure);
    }
  }
  const current = pending.get(key);
  if (current) {
    const token = await current;
    if (token === rejected) return accessToken(dir, auth, send, rejected);
    return token;
  }
  const work = load();
  pending.set(key, work);
  try {
    return await work;
  } finally {
    pending.delete(key);
  }
}
