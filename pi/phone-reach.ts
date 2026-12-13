import { connect, isIPv4, type Socket } from "node:net";
import { adbAttached, adbConnect, adbDisconnect } from "./adb.ts";

// Android takes the wireless debugging port from its ephemeral range each time it is switched on.
const ephemeral = { from: 32768, to: 60999 };
const patience = { sockets: 300, answer: 2500, first: 5000, whole: 20_000 };

const payload = Buffer.from("host::\0");
const greeting = Buffer.alloc(24 + payload.length);
greeting.write("CNXN", 0, "latin1");
greeting.writeUInt32LE(0x01000001, 4);
greeting.writeUInt32LE(256 * 1024, 8);
greeting.writeUInt32LE(payload.length, 12);
greeting.writeUInt32LE(
  payload.reduce((sum, byte) => sum + byte, 0),
  16,
);
greeting.writeUInt32LE((greeting.readUInt32LE(0) ^ 0xffffffff) >>> 0, 20);
payload.copy(greeting, 24);

// Wireless debugging answers a plain adb greeting with a message that asks for TLS.
function asksForTls(reply: Buffer) {
  return (
    reply.toString("latin1", 0, 4) === "STLS" &&
    reply.readUInt32LE(12) === 0 &&
    reply.readUInt32LE(20) === (reply.readUInt32LE(0) ^ 0xffffffff) >>> 0
  );
}

type Dial = (options: { host: string; port: number }) => Socket;

// "absent" means that nothing came back at all, not even a refusal.
function probe(host: string, port: number, wait: number, dial: Dial, live: Set<Socket>) {
  return new Promise<"adb" | "other" | "absent">((resolve) => {
    const socket = dial({ host, port });
    live.add(socket);
    let answer: "adb" | "other" | "absent" = "absent";
    let seen = Buffer.alloc(0);
    socket.setTimeout(wait, () => socket.destroy());
    socket.once("connect", () => {
      answer = "other";
      socket.write(greeting);
    });
    socket.on("data", (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      if (seen.length < 24) return;
      if (asksForTls(seen)) answer = "adb";
      socket.destroy();
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ECONNRESET") answer = "other";
    });
    socket.once("close", () => {
      live.delete(socket);
      resolve(answer);
    });
  });
}

export async function debugPort(
  address: string,
  { from, to } = ephemeral,
  { sockets, answer, first, whole } = patience,
  dial: Dial = connect,
  signal?: AbortSignal,
) {
  // A name could lead this search to one host and the adb server to another.
  if (!isIPv4(address) || signal?.aborted) return;
  const live = new Set<Socket>();
  let next = from + 1;
  let found: number | undefined;
  const stop = () => {
    next = to + 1;
    for (const socket of live) socket.destroy();
  };
  signal?.addEventListener("abort", stop, { once: true });
  const deadline = setTimeout(stop, whole);
  async function sweep() {
    while (next <= to) {
      const port = next++;
      if ((await probe(address, port, answer, dial, live)) !== "adb") continue;
      found ??= port;
      stop();
    }
  }
  try {
    // An address that is not there would keep every probe waiting, so one probe asks first.
    const opening = await probe(address, from, first, dial, live);
    if (signal?.aborted) return;
    if (opening !== "other") return opening === "adb" ? from : undefined;
    await Promise.all(Array.from({ length: sockets }, sweep));
    return signal?.aborted ? undefined : found;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", stop);
    stop();
  }
}

export type ReachSteps = {
  attached?: () => Promise<string[]>;
  find?: (address: string, signal?: AbortSignal) => Promise<number | undefined>;
  attach?: (target: string) => Promise<boolean>;
  detach?: (target: string) => Promise<void>;
  poll?: number;
  grace?: number;
};

export async function reachPhone(
  address: string,
  known?: string,
  {
    attached = adbAttached,
    find = (target, signal) => debugPort(target, ephemeral, patience, connect, signal),
    attach = adbConnect,
    detach = adbDisconnect,
    poll = 250,
    grace = 0,
  }: ReachSteps = {},
) {
  const hasKnown = async () =>
    known !== undefined && (await attached().catch(() => [] as string[])).includes(known);
  // On the owner's own network adb finds the phone by itself, under the serial the owner configured.
  if (await hasKnown()) return known;
  const ac = new AbortController();
  const search = Promise.resolve()
    .then(() => find(address, ac.signal))
    .catch(() => undefined);
  let port: number | undefined;
  if (known === undefined) {
    port = await search;
  } else {
    let wake: (() => void) | undefined;
    let searchDone = false;
    let searchFound = false;
    const deadline = Date.now() + grace;
    void search.then((result) => {
      searchDone = true;
      searchFound = result !== undefined;
      wake?.();
    });
    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wake = undefined;
          resolve();
        }, ms);
        wake = () => {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        };
      });
    for (;;) {
      if (searchFound) break;
      const remaining = deadline - Date.now();
      if (searchDone && remaining <= 0) break;
      await pause(searchDone ? Math.min(poll, remaining) : poll);
      if (searchFound) break;
      if (await hasKnown()) {
        ac.abort();
        await search;
        return known;
      }
    }
    port = await search;
  }
  if (port === undefined) return;
  const target = address + ":" + port;
  if (await attach(target).catch(() => false)) return target;
  // A failed attempt stays in the server's device list as an offline entry.
  await detach(target).catch(() => {});
}
