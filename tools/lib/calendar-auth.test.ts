import assert from "node:assert/strict";
import { type IncomingMessage, type ServerResponse, type RequestListener } from "node:http";
import { PassThrough } from "node:stream";
import test from "node:test";
import { waitForRedirect } from "./calendar-auth.ts";

for (const source of ["loopback", "paste"])
  test("login accepts " + source + " and rejects wrong state", async (t) => {
    const input = new PassThrough();
    const output: string[] = [];
    t.mock.method(console, "error", (message: string) => output.push(message));
    let handler: RequestListener;
    let closed = false;
    const redirect = "http://127.0.0.1:1234/callback";
    const code = "private-code";
    const deliver = (state: string) => {
      const url = new URL(redirect);
      url.searchParams.set("state", state);
      url.searchParams.set("code", state === "expected" ? code : "wrong-code");
      if (source === "paste") input.write(url.href + "\n");
      else
        handler.call(
          undefined as never,
          { method: "GET", url: url.pathname + url.search } as IncomingMessage,
          {
            writeHead(status: number) {
              assert.equal(status, state === "expected" ? 200 : 400);
            },
            end(message: string) {
              output.push(message);
            },
          } as ServerResponse,
        );
    };
    const result = await waitForRedirect(
      "expected",
      () => {
        deliver("wrong");
        deliver("expected");
        input.write(redirect + "?state=expected&code=other\n");
      },
      input,
      async (fn) => {
        handler = fn;
        return {
          redirect,
          close() {
            closed = true;
          },
        };
      },
    );
    assert.ok(result.code === code && result.redirect_uri === redirect && closed);
    assert.ok(!output.join("").includes(code));
  });
