import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { adbAttached, adbConnect, adbDisconnect, adbReady, adbShell } from "./adb.ts";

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

test("ADB attaches and drops a device by its address", async (t) => {
  const requests: string[] = [];
  const answers = [
    "connected to 192.0.2.10:40000",
    "already connected to 192.0.2.10:40000",
    "failed to connect to 192.0.2.10:40000",
    "connected to 192.0.2.11:40000",
    "connected to ",
    "disconnected 192.0.2.10:40000",
    "192.0.2.10:40000\tdevice\nserial-1\toffline\nserial-2\tdevice\nserial-3\tdevice\toffline\ndevice\n",
    "",
  ];
  const server = createServer((socket) =>
    socket.once("data", (chunk) => {
      requests.push(chunk.toString());
      const answer = answers[requests.length - 1];
      socket.end("OKAY" + answer.length.toString(16).padStart(4, "0") + answer);
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const target = "192.0.2.10:40000";
  assert.equal(await adbConnect(target, address.port), true);
  assert.equal(await adbConnect(target, address.port), true);
  for (let refused = 0; refused < 3; refused++)
    assert.equal(await adbConnect(target, address.port), false);
  await adbDisconnect(target, address.port);
  assert.deepEqual(await adbAttached(address.port), ["192.0.2.10:40000", "serial-2"]);
  assert.deepEqual(await adbAttached(address.port), []);
  assert.deepEqual(requests, [
    ...Array(5).fill("001dhost:connect:192.0.2.10:40000"),
    "0020host:disconnect:192.0.2.10:40000",
    ...Array(2).fill("000chost:devices"),
  ]);
});

test("adbReady reports whether the local ADB server answers host:version", async () => {
  const requests: string[] = [];
  const replies = ["OKAY00040029", "FAIL0004down"];
  const server = createServer((socket) =>
    socket.once("data", (chunk) => {
      requests.push(chunk.toString());
      socket.end(replies[requests.length - 1]);
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  assert.equal(await adbReady(address.port), true);
  assert.equal(await adbReady(address.port), false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.equal(await adbReady(address.port), false);
  assert.deepEqual(requests, ["000chost:version", "000chost:version"]);
});
