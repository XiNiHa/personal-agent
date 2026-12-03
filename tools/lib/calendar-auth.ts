import { randomBytes } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import type { Readable } from "node:stream";
import { createInterface } from "node:readline";
import type { AddressInfo } from "node:net";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";
import * as v from "valibot";
import { parse } from "./parse.ts";
import { readSecret, setSecretValue } from "./secrets.ts";

const failure = v.object({
  response: v.object({
    status: v.number(),
    data: v.unknown(),
  }),
});

function sanitizedError(error: unknown): Error {
  if (!v.is(failure, error)) return new Error("Google request failed");
  const { status, data } = parse(failure, error, "Google error").response;
  if (v.is(v.object({ error: v.literal("invalid_grant") }), data))
    return new Error("Google authorization expired. Run login again.");
  return new Error(`Google request failed (HTTP ${status})`);
}
async function request<T>(action: Promise<T>) {
  try {
    return await action;
  } catch (error) {
    throw sanitizedError(error);
  }
}

async function googleClient(root: string, persona: string) {
  const read = async (name: string) => (await readSecret(root, persona, name)).toString().trim();
  const clientSecret = await read("google-oauth-client-secret");
  const client = new OAuth2Client({
    clientId: await read("google-oauth-client-id"),
    clientSecret,
    // The default debug interceptor logs the token response.
    useAuthRequestParameters: false,
    transporterOptions: { timeout: 30_000, redirect: "error", fetchImplementation: fetch },
  });
  const sensitive = new Set([clientSecret]);
  client.on("tokens", (tokens) => {
    for (const token of [tokens.access_token, tokens.refresh_token, tokens.id_token])
      if (token) sensitive.add(token);
  });
  function containsSecret(value: string) {
    return [...sensitive].some(
      (s) => s && (value.includes(s) || value.includes(JSON.stringify(s).slice(1, -1))),
    );
  }
  return { client, request, containsSecret, sensitive, read };
}

export async function session(root: string, persona: string) {
  const auth = await googleClient(root, persona);
  const refresh_token = await auth.read("google-calendar-refresh-token");
  auth.sensitive.add(refresh_token);
  auth.client.setCredentials({ refresh_token });
  return auth;
}

const reuseMs = 5 * 60_000;
const recent = new Map<string, { at: number; value: ReturnType<typeof freshCredentials> }>();

async function freshCredentials(root: string, persona: string) {
  const auth = await session(root, persona);
  const result = await auth.request(auth.client.getAccessToken());
  const { token } = parse(
    v.object({ token: v.pipe(v.string(), v.nonEmpty()) }),
    result,
    "Google access token",
  );
  return { token, containsSecret: auth.containsSecret };
}

// Tool calls arrive in bursts; one decrypt and refresh serves the burst.
export function credentials(root: string, persona: string) {
  const key = JSON.stringify([root, persona]);
  const hit = recent.get(key);
  if (hit && Date.now() - hit.at < reuseMs) return hit.value;
  const value = freshCredentials(root, persona);
  recent.set(key, { at: Date.now(), value });
  value.catch(() => recent.delete(key));
  return value;
}

export async function login(root: string, persona: string) {
  const { client, sensitive } = await googleClient(root, persona);
  const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
  const state = randomBytes(32).toString("base64url");
  const { code, redirect_uri } = await waitForRedirect(state, (redirect) => {
    console.log(
      "Open this URL. If the browser cannot reach the callback, paste its redirect address here.",
    );
    console.log(
      client.generateAuthUrl({
        redirect_uri: redirect,
        scope: [
          "calendar.calendarlist.readonly",
          "calendar.events.freebusy",
          "calendar.events.readonly",
          "calendar.events",
        ].map((scope) => "https://www.googleapis.com/auth/" + scope),
        access_type: "offline",
        prompt: "consent",
        state,
        code_challenge_method: CodeChallengeMethod.S256,
        code_challenge: codeChallenge,
      }),
    );
  });
  sensitive.add(code);
  sensitive.add(codeVerifier);
  const { tokens } = await request(client.getToken({ code, codeVerifier, redirect_uri }));
  const grant = v.object({ refresh_token: v.pipe(v.string(), v.nonEmpty()) });
  if (!v.is(grant, tokens)) throw new Error("Missing refresh token in Google response");
  await setSecretValue(
    root,
    persona,
    "google-calendar-refresh-token",
    Buffer.from(parse(grant, tokens, "Google grant").refresh_token),
  );
  console.log("Calendar login successful.");
}

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  return {
    redirect: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/callback",
    close() {
      server.close();
    },
  };
}

export async function waitForRedirect(
  state: string,
  prompt: (redirect: string) => void,
  input: Readable = process.stdin,
  start = listen,
) {
  const callback = Promise.withResolvers<string>();
  const receive = redirectReceiver(state, callback);
  const listener = await start((req, res) => {
    const ok =
      req.method === "GET" &&
      receive(listener.redirect, new URL(listener.redirect).origin + req.url);
    res.writeHead(ok ? 200 : 400, {
      "Content-Type": "text/plain",
      "Cache-Control": "no-store",
      Connection: "close",
    });
    res.end(ok ? "Return to the terminal." : "Invalid callback.");
  });
  const lines = createInterface({
    input,
    terminal: input === process.stdin && Boolean(process.stdin.isTTY),
  });
  lines.on("line", (line) => {
    if (!receive(listener.redirect, line.trim())) console.error("Invalid redirect address.");
  });
  const timer = setTimeout(() => callback.reject(new Error("Google login timed out")), 600_000);
  try {
    prompt(listener.redirect);
    return { code: await callback.promise, redirect_uri: listener.redirect };
  } finally {
    lines.close();
    clearTimeout(timer);
    listener.close();
  }
}

function redirectReceiver(
  state: string,
  callback: Pick<PromiseWithResolvers<string>, "resolve" | "reject">,
) {
  let consumed = false;
  return (redirect: string, input: string) => {
    if (consumed || !URL.canParse(input)) return false;
    const url = new URL(input);
    if (input.split("?")[0] !== redirect || url.hash || url.searchParams.get("state") !== state)
      return false;
    const code = url.searchParams.get("code");
    if (!code && !url.searchParams.has("error")) return false;
    consumed = true;
    if (code) callback.resolve(code);
    else callback.reject(new Error("Google authorization declined"));
    return true;
  };
}
