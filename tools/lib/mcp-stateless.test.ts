import assert from "node:assert/strict";
import test from "node:test";
import { request } from "./mcp-stateless.ts";

const rpc = (result: unknown) => ({ jsonrpc: "2.0", id: 1, result });
const complete = { resultType: "complete", content: [{ type: "text", text: "done" }] };
const state = "opaque-state-fixture";
const token = "private-access-token";
const auth = {
  token,
  containsSecret: (s: string) =>
    ["private-client-secret", "private-refresh-token"].some((secret) => s.includes(secret)),
};

for (const stream of [false, true])
  test("stateless call over " + (stream ? "SSE" : "JSON"), async () => {
    const result = await request(
      "tools/call",
      { name: "get_event", arguments: {} },
      auth,
      undefined,
      undefined,
      async (url, init) => {
        assert.equal(url, "https://calendarmcp.googleapis.com/mcp/v1");
        const h = new Headers(init?.headers);
        assert.ok(h.get("authorization") === "Bearer " + token);
        assert.equal(h.get("content-type"), "application/json");
        assert.equal(h.get("accept"), "application/json, text/event-stream");
        assert.equal(h.get("mcp-protocol-version"), "2026-07-28");
        assert.equal(h.get("mcp-method"), "tools/call");
        assert.equal(h.get("mcp-name"), "get_event");
        assert.equal(init?.redirect, "error");
        assert.ok(init.signal);
        const body = JSON.parse(String(init.body));
        const { _meta: meta } = body.params;
        assert.equal(meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
        assert.deepEqual(meta["io.modelcontextprotocol/clientCapabilities"], {
          elicitation: { form: {} },
        });
        assert.ok(meta["io.modelcontextprotocol/clientInfo"].name);
        return stream
          ? new Response(": ping\r\n\r\ndata: " + JSON.stringify(rpc(complete)) + "\r\n\r\n", {
              headers: { "content-type": "text/event-stream" },
            })
          : Response.json(rpc(complete));
      },
    );
    assert.deepEqual(result, complete);
  });

test("confirmation replay and bounded rounds", async () => {
  const prompt = {
    resultType: "input_required",
    requestState: state,
    inputRequests: { choice: {} },
  };
  const answer = { choice: { action: "decline" } };
  let calls = 0;
  await request(
    "tools/call",
    { name: "write" },
    auth,
    async () => answer,
    undefined,
    async (_url, init) => {
      const { params } = JSON.parse(String(init?.body));
      if (calls++ === 0) return Response.json(rpc(prompt));
      assert.ok(params.requestState === state && params.name === "write");
      assert.deepEqual(params.inputResponses, answer);
      return Response.json(rpc(complete));
    },
  );
  assert.equal(calls, 2);
  await assert.rejects(
    request(
      "tools/call",
      { name: "write" },
      auth,
      async () => answer,
      undefined,
      async () => Response.json(rpc(prompt)),
    ),
    /round limit/,
  );
});

test("errors and echoed secrets have safe diagnostics", async () => {
  for (const send of [
    () => new Response(token, { status: 403 }),
    () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: token } }),
    () => new Response(state),
    () => Response.json(rpc({ ...complete, content: [token] })),
    () => Response.json(rpc({ ...complete, content: ["private-client-secret"] })),
    () => Response.json(rpc({ ...complete, content: ["private-refresh-token"] })),
    () =>
      Response.json(
        rpc({
          resultType: "input_required",
          requestState: state,
          inputRequests: { message: state },
        }),
      ),
    () => {
      throw new Error(token);
    },
  ])
    await assert.rejects(
      request("tools/call", { name: "write" }, auth, undefined, undefined, async () => send()),
      (e) =>
        e instanceof Error &&
        ![token, state, "private-client-secret", "private-refresh-token"].some((secret) =>
          e.message.includes(secret),
        ),
    );
});
