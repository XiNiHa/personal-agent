import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { trustedTools } from "../pi/trusted-tools.ts";
import { runVault } from "./vault.ts";

const expectedPrompt = (action: string) => `Vault: ${action}. Enter the authenticator code.`;

test("CLI and registered vault tool prompt for the actual operation and name", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vault-client-"));
  const path = join(dir, "socket");
  const requests: string[] = [];
  let response: unknown;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let request = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      request += chunk;
      if (request.endsWith("\n")) {
        requests.push(request);
        socket.end(JSON.stringify(response) + "\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const prompts: string[] = [];
  const ask = async (prompt: string) => {
    prompts.push(prompt);
    return "123456";
  };
  const cli = (...args: string[]) =>
    runVault(args, Readable.from([Buffer.from("fixture\n")]), ask, path);
  response = { names: ["example"] };
  assert.equal(await cli("list"), "example");
  response = { value: "fixture\n" };
  assert.equal(await cli("get", "example"), "fixture\n");
  response = { ok: true };
  await cli("set", "example");
  await cli("delete", "example");
  assert.equal(await cli("check"), "Done.");
  const typed = Object.assign(Readable.from([]), { isTTY: true });
  await runVault(
    ["set", "example"],
    typed,
    async (prompt) => (prompt.startsWith("Value") ? "typed" : "123456"),
    path,
  );
  let tool!: ToolDefinition;
  trustedTools(
    {
      registerTool(def: ToolDefinition) {
        if (def.name === "vault") tool = def;
      },
    } as ExtensionAPI,
    "",
    undefined,
    path,
  );
  let cardName: string | undefined;
  let cardReply: object;
  const cardCalls: unknown[] = [];
  const call = (args: object, hasUI = true) =>
    tool.execute("", args, undefined, undefined, {
      hasUI,
      ui: { input: ask },
      tools: cardName ? [{ name: cardName }] : [],
      async executeTool(name: string, cardArgs: unknown) {
        assert.equal(name, cardName);
        cardCalls.push(cardArgs);
        return {
          isError: false,
          result: { content: [{ type: "text", text: JSON.stringify(cardReply) }] },
        };
      },
    } as unknown as Parameters<typeof tool.execute>[4]);
  await assert.rejects(call({ op: "get", name: "example" }, false), /interactive session/);
  await assert.rejects(call({ op: "get", name: "example", code: "123456" }), /Invalid vault/);
  await assert.rejects(call({ op: "delete", name: "example" }), /Invalid vault/);
  await call({ op: "set", name: "example", value: "fixture\n" });
  response = { names: [] };
  assert.deepEqual((await call({ op: "list" }, false)).content, [
    { type: "text", text: "The vault is empty." },
  ]);
  response = { value: "fixture\n" };
  assert.deepEqual((await call({ op: "get", name: "example" })).content, [
    { type: "text", text: "fixture\n" },
  ]);
  assert.deepEqual(prompts, [
    ...["get", "set", "delete"].map((op) => expectedPrompt(`${op} secret "example"`)),
    expectedPrompt("check"),
    ...["set", "get"].map((op) => expectedPrompt(`${op} secret "example"`)),
  ]);
  const list = { op: "list" },
    get = { op: "get", name: "example", code: "123456" },
    set = { ...get, op: "set", value: "fixture\n" };
  assert.deepEqual(
    requests.map((line) => JSON.parse(line)),
    [
      list,
      get,
      set,
      { ...get, op: "delete" },
      { op: "check", code: "123456" },
      { ...set, value: "typed" },
      set,
      list,
      get,
    ],
  );
  cardName = "mcp__t3-code__request_secret";
  const file = join(dir, "card-code");
  await writeFile(file, "654321");
  cardReply = { status: "saved", file };
  const getArgs = { op: "get", name: "example" };
  assert.deepEqual((await call(getArgs, false)).content, [{ type: "text", text: "fixture\n" }]);
  assert.deepEqual(JSON.parse(requests.at(-1)!), { ...getArgs, code: "654321" });
  cardName = "mcp__t3_code__request_secret";
  cardReply = { status: "declined", file };
  const count = requests.length;
  const setArgs = { op: "set", name: "example", value: "private fixture" };
  await assert.rejects(call(setArgs), { message: "A six-digit authenticator code is required" });
  assert.deepEqual(
    cardCalls,
    ["get", "set"].map((op) => ({
      label: "Vault authenticator code",
      reason: expectedPrompt(`${op} secret "example"`),
      delivery: "file",
    })),
  );
  await writeFile(file, "invalid private fixture");
  cardReply = { status: "saved", file };
  await assert.rejects(call(getArgs), { message: "A six-digit authenticator code is required" });
  assert.equal(requests.length, count);

  response = { names: [42] };
  await assert.rejects(cli("list"), /Invalid vault list/);
});
