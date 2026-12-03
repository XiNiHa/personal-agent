import * as v from "valibot";
import { parse } from "./parse.ts";

const endpoint = "https://calendarmcp.googleapis.com/mcp/v1";
const version = "2026-07-28";
const maxRounds = 4;
const fields = v.custom<Record<string, unknown>>(
  (value) => value !== null && typeof value === "object" && !Array.isArray(value),
);
const envelope = v.object({ jsonrpc: v.literal("2.0"), id: v.literal(1), result: fields });
const rpcError = v.object({
  jsonrpc: v.literal("2.0"),
  id: v.literal(1),
  error: v.object({ code: v.number(), message: v.optional(v.string()) }),
});
function decode(value: unknown) {
  if (v.is(rpcError, value)) return { rejected: true as const, message: value.error.message };
  return { rejected: false as const, result: parse(envelope, value, "MCP response").result };
}
const pending = v.object({
  resultType: v.literal("input_required"),
  requestState: v.pipe(v.string(), v.nonEmpty()),
  inputRequests: fields,
});

export interface Credentials {
  token: string;
  containsSecret: (text: string) => boolean;
}

async function readResult(response: Response) {
  if (!response.headers.get("content-type")?.startsWith("text/event-stream"))
    return decode(await response.json());
  const stream = response.body?.pipeThrough(new TextDecoderStream());
  if (stream) {
    let buffer = "";
    for await (const chunk of stream) {
      buffer += chunk;
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const event = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        const value = JSON.parse(data);
        if (value.id === undefined && typeof value.method === "string") continue;
        return decode(value);
      }
    }
  }
  throw new Error("Missing MCP response");
}

export async function request(
  method: "tools/list" | "tools/call" | "server/discover",
  params: Record<string, unknown>,
  auth?: Credentials,
  handleInput?: (requests: Record<string, unknown>) => Promise<Record<string, unknown>>,
  signal?: AbortSignal,
  send = fetch,
) {
  const states = new Set<string>();
  let rounds = 0;
  let continuation = {};
  for (;;) {
    const timeout = AbortSignal.timeout(30_000);
    let response: Response;
    try {
      response = await send(endpoint, {
        method: "POST",
        redirect: "error",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": version,
          "Mcp-Method": method,
          ...(method === "tools/call" && { "Mcp-Name": String(params.name) }),
          ...(auth && { authorization: "Bearer " + auth.token }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            ...continuation,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": version,
              "io.modelcontextprotocol/clientInfo": { name: "Pi Calendar", version: "1" },
              "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
            },
          },
        }),
      });
    } catch {
      throw new Error("Calendar MCP request failed");
    }
    if (!response.ok) throw new Error(`Calendar MCP request failed (HTTP ${response.status})`);
    const reply = await readResult(response).catch(() => {
      throw new Error("Invalid Calendar MCP response");
    });
    // Text that is about to leave this function must not carry a credential or a request state.
    const leaks = (text: string) =>
      Boolean(auth?.containsSecret(text)) ||
      Boolean(auth && text.includes(JSON.stringify(auth.token).slice(1, -1))) ||
      [...states].some((state) => text.includes(JSON.stringify(state).slice(1, -1)));
    if (reply.rejected) {
      // The server's reason, such as an invalid argument, is what lets the caller correct the call.
      const reason = (reply.message ?? "").slice(0, 300);
      const safe = reason && !leaks(JSON.stringify(reason));
      throw new Error("Calendar MCP rejected the request" + (safe ? ": " + reason : ""));
    }
    const result = reply.result;
    const needsInput = result.resultType === "input_required";
    if (needsInput && typeof result.requestState === "string") states.add(result.requestState);
    const visible = JSON.stringify(needsInput ? result.inputRequests : result) ?? "";
    if (leaks(visible)) throw new Error("Calendar MCP returned sensitive data");
    if (!needsInput) return result;
    if (!v.is(pending, result) || !handleInput) throw new Error("Invalid Calendar input request");
    const { requestState, inputRequests } = parse(pending, result, "input request");
    if (++rounds > maxRounds) throw new Error("Calendar confirmation round limit exceeded");
    continuation = { requestState, inputResponses: await handleInput(inputRequests) };
  }
}
