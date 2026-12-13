import { createConnection } from "node:net";

function frame(payload: string) {
  const size = Buffer.byteLength(payload);
  if (size > 0xffff) throw new Error("ADB request too large");
  return size.toString(16).padStart(4, "0") + payload;
}

type Reply = { message(): Promise<string>; rest(): Promise<string> };

async function converse<T>(
  port: number,
  wait: number,
  requests: string[],
  finish: (reply: Reply) => Promise<T>,
) {
  const socket = createConnection(port, "127.0.0.1");
  const timeout = setTimeout(() => socket.destroy(new Error("ADB timed out")), wait);
  const chunks = socket[Symbol.asyncIterator]();
  let buffered: Buffer = Buffer.alloc(0);

  async function read(size: number) {
    while (buffered.length < size) {
      const chunk = await chunks.next();
      if (chunk.done) throw new Error("Incomplete ADB response");
      buffered = Buffer.concat([buffered, chunk.value]);
    }
    const bytes = buffered.subarray(0, size);
    buffered = buffered.subarray(size);
    return bytes;
  }
  async function message() {
    const length = (await read(4)).toString("latin1");
    if (!/^[0-9a-f]{4}$/i.test(length)) throw new Error("Invalid ADB message length");
    return (await read(parseInt(length, 16))).toString();
  }
  async function rest() {
    const output = [buffered];
    for (;;) {
      const chunk = await chunks.next();
      if (chunk.done) return Buffer.concat(output).toString();
      output.push(chunk.value);
    }
  }

  try {
    for (const request of requests) {
      socket.write(frame(request));
      const status = (await read(4)).toString("latin1");
      if (status === "FAIL") throw new Error("ADB failed: " + (await message()));
      if (status !== "OKAY") throw new Error("Invalid ADB status");
    }
    return await finish({ message, rest });
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}

export const adbShell = (serial: string, command: string, port = 5037) =>
  converse(port, 5000, ["host:transport:" + serial, "shell:" + command], ({ rest }) => rest());

// The server waits ten seconds for a device that accepts the connection and then says nothing.
export async function adbConnect(target: string, port = 5037) {
  const answer = await converse(port, 15_000, ["host:connect:" + target], ({ message }) =>
    message(),
  );
  return answer === "connected to " + target || answer === "already connected to " + target;
}

export async function adbReady(port = 5037) {
  try {
    await converse(port, 2000, ["host:version"], ({ message }) => message());
    return true;
  } catch {
    return false;
  }
}

export async function adbAttached(port = 5037) {
  const listing = await converse(port, 5000, ["host:devices"], ({ message }) => message());
  return listing
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((fields) => fields.length === 2 && fields[1] === "device")
    .map(([serial]) => serial);
}

export async function adbDisconnect(target: string, port = 5037) {
  await converse(port, 5000, ["host:disconnect:" + target], ({ message }) => message());
}
