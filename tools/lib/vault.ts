import { createConnection } from "node:net";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import { parse } from "./parse.ts";

const name = v.pipe(v.string(), v.maxLength(128), v.regex(/^[a-z0-9][a-z0-9-]*$/));
export const toolRequest = v.variant("op", [
  v.strictObject({ op: v.literal("list") }),
  v.strictObject({ op: v.literal("get"), name }),
  v.strictObject({
    op: v.literal("set"),
    name,
    value: v.pipe(
      v.string(),
      v.check((value) => Buffer.byteLength(value) <= 16384),
    ),
  }),
]);
const ownerRequest = v.union([
  toolRequest,
  v.strictObject({ op: v.literal("delete"), name }),
  v.strictObject({ op: v.literal("check") }),
]);
export async function vault(
  raw: unknown,
  ask: (prompt: string) => Promise<string | undefined>,
  socketPath = "/run/personal-agent-vault.sock",
) {
  const result = v.safeParse(ownerRequest, raw);
  if (!result.success) throw new Error("Invalid vault operation, name or value");
  const request = result.output;
  let code;
  if (request.op !== "list") {
    const action = "name" in request ? `${request.op} secret "${request.name}"` : request.op;
    code = await ask(`Vault: ${action}. Enter the authenticator code.`);
    if (!code || !/^\d{6}$/.test(code))
      throw new Error("A six-digit authenticator code is required");
  }
  const socket = createConnection(socketPath);
  socket.setTimeout(15000, () => socket.destroy(new Error("Vault timed out")));
  try {
    socket.write(JSON.stringify({ ...request, code }) + "\n");
    const rawReply: unknown = JSON.parse(await text(socket));
    const failure = v.safeParse(v.strictObject({ error: v.string() }), rawReply);
    if (failure.success) throw new Error(failure.output.error);
    if (request.op === "list")
      return parse(v.strictObject({ names: v.array(name) }), rawReply, "vault list").names.join(
        "\n",
      );
    if (request.op === "get")
      return parse(v.strictObject({ value: v.string() }), rawReply, "vault value").value;
    parse(v.strictObject({ ok: v.literal(true) }), rawReply, "vault acknowledgement");
    return "Done.";
  } finally {
    socket.destroy();
  }
}
