import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, type Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { debugPort, reachPhone } from "./phone-reach.ts";

function header(command: string, magic = true, length = 0) {
  const head = Buffer.alloc(24);
  head.write(command, 0, "latin1");
  head.writeUInt32LE(0x01000000, 4);
  head.writeUInt32LE(length, 12);
  if (magic) head.writeUInt32LE((head.readUInt32LE(0) ^ 0xffffffff) >>> 0, 20);
  return head;
}

async function listen(t: TestContext, answer: (socket: Socket, greeting: Buffer) => void) {
  const server = createServer((socket) => {
    let seen = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      if (seen.length === 31) answer(socket, seen);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

type Kind = "refuses" | "asks" | "quiet" | "absent" | "breaks";

function fake(kind: (port: number) => Kind) {
  const dialled: number[] = [];
  let live = 0;
  const dial = ({ port }: { port: number }) => {
    if (kind(port) === "breaks") throw new Error("No socket");
    dialled.push(port);
    live++;
    const socket = new EventEmitter() as Socket;
    let timer: NodeJS.Timeout | undefined;
    let closed = false;
    socket.setTimeout = (ms, expired) => {
      timer = setTimeout(expired!, ms);
      return socket;
    };
    socket.write = () => {
      if (kind(port) === "asks") queueMicrotask(() => socket.emit("data", header("STLS")));
      return true;
    };
    socket.destroy = () => {
      if (closed) return socket;
      closed = true;
      live--;
      clearTimeout(timer);
      queueMicrotask(() => socket.emit("close"));
      return socket;
    };
    queueMicrotask(() => {
      switch (kind(port)) {
        case "absent":
          break;
        case "refuses":
          socket.emit("error", Object.assign(new Error("Refused"), { code: "ECONNREFUSED" }));
          socket.destroy();
          break;
        default:
          socket.emit("connect");
      }
    });
    return socket;
  };
  return { dial, dialled, live: () => live };
}

const find = async () => 40_000;
const range = { from: 40_000, to: 49_999 };

test("only a complete answer that asks for TLS marks the debugging port", async (t) => {
  const patience = { sockets: 4, answer: 200, first: 2000, whole: 10_000 };
  const greetings: Buffer[] = [];
  const debugging = await listen(t, (socket, greeting) => {
    greetings.push(greeting);
    const reply = header("STLS");
    socket.write(reply.subarray(0, 3));
    setImmediate(() => socket.write(reply.subarray(3)));
  });
  assert.equal(
    await debugPort("127.0.0.1", { from: debugging, to: debugging }, patience),
    debugging,
  );
  const [hello] = greetings;
  assert.equal(hello.toString("latin1", 0, 4), "CNXN");
  assert.equal(hello.readUInt32LE(12), 7);
  assert.equal(hello.readUInt32LE(16), 562);
  assert.equal(hello.readUInt32LE(20), (hello.readUInt32LE(0) ^ 0xffffffff) >>> 0);
  assert.equal(hello.toString("latin1", 24), "host::\0");
  for (const answer of [
    (socket: Socket) => socket.end("STLS"),
    (socket: Socket) => socket.end(header("STLS", false)),
    (socket: Socket) => socket.end(header("STLS", true, 1)),
    (socket: Socket) => socket.end(header("AUTH")),
    (socket: Socket) => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"),
    () => {},
  ]) {
    const port = await listen(t, answer);
    assert.equal(await debugPort("127.0.0.1", { from: port, to: port }, patience), undefined);
  }
});

test("the sweep takes the debugging port among closed and quiet ones and lets go of every socket", async () => {
  const { dial, dialled, live } = fake((port) => {
    switch (port) {
      case 40_100:
      case 40_200:
        return "quiet";
      case 40_500:
        return "asks";
      default:
        return "refuses";
    }
  });
  const patience = { sockets: 20, answer: 20, first: 20, whole: 10_000 };
  assert.equal(await debugPort("192.0.2.10", range, patience, dial), 40_500);
  assert.ok(dialled.includes(40_100) && dialled.length < 1000);
  assert.equal(live(), 0);
});

test("a name is not searched, and an address that answers nothing costs one probe", async () => {
  const { dial, dialled, live } = fake(() => "absent");
  const patience = { sockets: 50, answer: 5, first: 5, whole: 1000 };
  assert.equal(await debugPort("phone.example", range, patience, dial), undefined);
  assert.deepEqual(dialled, []);
  assert.equal(await debugPort("192.0.2.10", range, patience, dial), undefined);
  assert.deepEqual(dialled, [40_000]);
  assert.equal(live(), 0);
});

test("the whole budget ends the search, the first probe included", async () => {
  const absent = fake(() => "absent");
  const started = Date.now();
  assert.equal(
    await debugPort(
      "192.0.2.10",
      range,
      { sockets: 2, answer: 20, first: 60_000, whole: 30 },
      absent.dial,
    ),
    undefined,
  );
  assert.ok(Date.now() - started < 5000);
  assert.equal(absent.live(), 0);
  const quiet = fake(() => "quiet");
  assert.equal(
    await debugPort(
      "192.0.2.10",
      range,
      { sockets: 2, answer: 20, first: 5, whole: 60 },
      quiet.dial,
    ),
    undefined,
  );
  assert.ok(quiet.dialled.length > 1 && quiet.dialled.length < 20);
  assert.equal(quiet.live(), 0);
});

test("a socket that cannot be opened ends the search and leaves none behind", async () => {
  const { dial, live } = fake((port) => (port === 40_010 ? "breaks" : "quiet"));
  const patience = { sockets: 20, answer: 1000, first: 5, whole: 10_000 };
  await assert.rejects(debugPort("192.0.2.10", range, patience, dial), /No socket/);
  assert.equal(live(), 0);
});

test("reaching prefers the serial adb already holds, then attaches the found port and drops a failed attempt", async () => {
  const calls: string[] = [];
  const target = "192.0.2.10:40000";
  const steps = (
    held: string[] | Error,
    answer: boolean | Error,
    fails = false,
    found: () => Promise<number | undefined> = find,
  ) => ({
    attached: async () => {
      calls.push("attached");
      if (held instanceof Error) throw held;
      return held;
    },
    find: found,
    attach: async (serial: string) => {
      calls.push("attach " + serial);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    detach: async (serial: string) => {
      calls.push("detach " + serial);
      if (fails) throw new Error("ADB server is down");
    },
  });
  assert.equal(
    await reachPhone("192.0.2.10", "serial", steps(["other", "serial"], true)),
    "serial",
  );
  assert.deepEqual(calls.splice(0), ["attached"]);
  for (const held of [["other"], new Error("ADB server is down")]) {
    assert.equal(await reachPhone("192.0.2.10", "serial", steps(held, true)), target);
    assert.deepEqual(calls.splice(0), ["attached", "attach " + target]);
  }
  assert.equal(await reachPhone("192.0.2.10", undefined, steps([target], true)), target);
  assert.deepEqual(calls.splice(0), ["attach " + target]);
  for (const answer of [false, new Error("ADB timed out")])
    for (const fails of [false, true]) {
      assert.equal(await reachPhone("192.0.2.10", undefined, steps([], answer, fails)), undefined);
      assert.deepEqual(calls.splice(0), ["attach " + target, "detach " + target]);
    }
  for (const none of [
    async () => undefined,
    async () => {
      throw new Error("No socket");
    },
  ]) {
    assert.equal(
      await reachPhone("192.0.2.10", undefined, steps([], true, false, none)),
      undefined,
    );
    assert.deepEqual(calls, []);
  }
});

test("aborting debugPort ends the search and releases every socket", async () => {
  const absent = fake(() => "absent");
  const ac = new AbortController();
  const started = Date.now();
  const pending = debugPort(
    "192.0.2.10",
    range,
    { sockets: 4, answer: 5000, first: 60_000, whole: 60_000 },
    absent.dial,
    ac.signal,
  );
  setTimeout(() => ac.abort(), 20);
  assert.equal(await pending, undefined);
  assert.ok(Date.now() - started < 5000);
  assert.equal(absent.live(), 0);
  assert.equal(
    await debugPort(
      "192.0.2.10",
      range,
      { sockets: 4, answer: 5000, first: 60_000, whole: 60_000 },
      absent.dial,
      ac.signal,
    ),
    undefined,
  );
  assert.deepEqual(absent.dialled, [40_000]);
});

test("reaching catches a known serial that appears while probing or during the grace window", async () => {
  let held: string[] = [];
  let aborted = false;
  const duringProbe = reachPhone("192.0.2.10", "serial", {
    attached: async () => held,
    find: async (_address, signal) =>
      new Promise<number | undefined>((resolve) => {
        const timer = setTimeout(() => resolve(undefined), 5000);
        signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            clearTimeout(timer);
            resolve(undefined);
          },
          { once: true },
        );
      }),
    attach: async () => false,
    detach: async () => {},
    poll: 10,
  });
  setTimeout(() => {
    held = ["serial"];
  }, 25);
  assert.equal(await duringProbe, "serial");
  assert.equal(aborted, true);

  held = [];
  const duringGrace = reachPhone("192.0.2.10", "serial", {
    attached: async () => held,
    find: async () => undefined,
    attach: async () => false,
    detach: async () => {},
    poll: 10,
    grace: 200,
  });
  setTimeout(() => {
    held = ["serial"];
  }, 30);
  assert.equal(await duringGrace, "serial");

  held = [];
  assert.equal(
    await reachPhone("192.0.2.10", "serial", {
      attached: async () => held,
      find: async () => undefined,
      attach: async () => false,
      detach: async () => {},
      poll: 10,
      grace: 30,
    }),
    undefined,
  );
});
