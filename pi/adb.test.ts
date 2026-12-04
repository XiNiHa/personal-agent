import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { adbShell } from "./adb.ts";

test("ADB exchanges framed requests and handles fragmented replies", async (t) => {
  for (const [transport, shell, expected] of [
    ["OKAY", "OKAYoutput", "output"],
    ["FAIL0007offline", "", /offline/],
    ["OKAY", "FAIL0006denied", /denied/],
    ["OKAY", "NOPE", /status/],
    ["OKAY", "FAILx000", /length/],
    ["OKAY", "FAIL0004ab", /Incomplete/],
  ] as const) {
    const server = createServer(async (socket) => {
      const chunks = socket[Symbol.asyncIterator]();
      for (const [request, response] of [
        ["0011host:transport:id", transport],
        ["0008shell:é", shell],
      ]) {
        let received: Buffer = Buffer.alloc(0);
        while (received.length < Buffer.byteLength(request)) {
          const chunk = await chunks.next();
          assert.ok(!chunk.done);
          received = Buffer.concat([received, chunk.value]);
        }
        assert.equal(received.toString(), request);
        socket.write(response.slice(0, 2));
        await new Promise<void>((resolve) => setImmediate(resolve));
        socket.write(response.slice(2));
        if (response !== "OKAY") break;
      }
      socket.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const result = adbShell("id", "é", address.port);
    if (typeof expected === "string") assert.equal(await result, expected);
    else await assert.rejects(result, expected);
  }
});

test("ADB times out while waiting for a response", async (t) => {
  const received = Promise.withResolvers<void>();
  const server = createServer((socket) => socket.once("data", () => received.resolve()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timeout = assert.rejects(adbShell("id", "command", address.port), /timed out/);
  await received.promise;
  t.mock.timers.tick(5000);
  await timeout;
});
