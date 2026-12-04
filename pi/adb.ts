import { createConnection } from "node:net";

function frame(payload: string) {
  const size = Buffer.byteLength(payload);
  if (size > 0xffff) throw new Error("ADB request too large");
  return size.toString(16).padStart(4, "0") + payload;
}

export async function adbShell(serial: string, command: string, port = 5037) {
  const socket = createConnection(port, "127.0.0.1");
  const timeout = setTimeout(() => socket.destroy(new Error("ADB timed out")), 5000);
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

  try {
    for (const request of ["host:transport:" + serial, "shell:" + command]) {
      socket.write(frame(request));
      const status = (await read(4)).toString("latin1");
      if (status === "FAIL") {
        const length = (await read(4)).toString("latin1");
        if (!/^[0-9a-f]{4}$/i.test(length)) throw new Error("Invalid ADB message length");
        throw new Error("ADB failed: " + (await read(parseInt(length, 16))).toString());
      }
      if (status !== "OKAY") throw new Error("Invalid ADB status");
    }
    const output = [buffered];
    for (;;) {
      const chunk = await chunks.next();
      if (chunk.done) return Buffer.concat(output).toString();
      output.push(chunk.value);
    }
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}
