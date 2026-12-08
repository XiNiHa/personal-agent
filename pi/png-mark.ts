import { crc32, deflateSync, inflateSync } from "node:zlib";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";

const signature = Buffer.from("89504e470d0a1a0a", "hex");
export const maxPngBytes = 32 * 1024 * 1024;
const maxPixels = 8 * 1024 * 1024;

function requirePng(condition: boolean): asserts condition {
  if (!condition) throw new Error("Unsupported or malformed phone PNG");
}

function chunk(name: string, data: Buffer) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(name, 4, "ascii");
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

function paeth(left: number, up: number, corner: number) {
  const p = left + up - corner;
  const dl = Math.abs(p - left),
    du = Math.abs(p - up),
    dc = Math.abs(p - corner);
  if (dl <= du && dl <= dc) return left;
  return du <= dc ? up : corner;
}

export function markPoint(raw: unknown, x: number, y: number) {
  const png = parse(v.instance(Buffer), raw, "screenshot");
  requirePng(png.length <= maxPngBytes && png.subarray(0, 8).equals(signature));
  let header: Buffer | undefined;
  const parts: Buffer[] = [];
  let ended = false,
    dataEnded = false,
    hasPalette = false;
  for (let pos = 8, count = 0; pos < png.length; count++) {
    const size = png.readUInt32BE(pos);
    const end = pos + 8 + size;
    requirePng(count < 8192 && end + 4 <= png.length);
    const type = png.toString("latin1", pos + 4, pos + 8);
    const data = png.subarray(pos + 8, end);
    requirePng(crc32(png.subarray(pos + 4, end)) === png.readUInt32BE(end));
    pos = end + 4;
    if (!header) {
      requirePng(type === "IHDR" && size === 13);
      header = data;
    } else if (type === "IDAT") {
      requirePng(!dataEnded);
      parts.push(data);
    } else if (type === "PLTE") {
      requirePng(!hasPalette && !parts.length && size > 0 && size <= 768 && size % 3 === 0);
      hasPalette = true;
    } else if (type === "IEND") {
      requirePng(size === 0 && pos === png.length);
      ended = true;
    } else {
      dataEnded ||= parts.length > 0;
      requirePng(/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(type) && !["tRNS", "acTL"].includes(type));
    }
  }
  requirePng(!!header && ended && parts.length > 0);
  const width = header.readUInt32BE(),
    height = header.readUInt32BE(4);
  requirePng(
    width * height <= maxPixels &&
      Number.isInteger(x) &&
      Number.isInteger(y) &&
      x >= 0 &&
      y >= 0 &&
      x < width &&
      y < height,
  );
  requirePng(
    header[8] === 8 &&
      [2, 6].includes(header[9]) &&
      header.subarray(10).every((byte) => byte === 0),
  );
  const channels = header[9] === 2 ? 3 : 4;
  const stride = width * channels + 1;
  const compressed = Buffer.concat(parts);
  const { buffer: pixels, engine } = parse(
    v.object({ buffer: v.instance(Buffer), engine: v.object({ bytesWritten: v.number() }) }),
    inflateSync(compressed, { maxOutputLength: stride * height, info: true }),
    "inflated PNG",
  );
  requirePng(engine.bytesWritten === compressed.length && pixels.length === stride * height);
  for (let row = 0; row < pixels.length; row += stride) {
    const filter = pixels[row];
    requirePng(filter <= 4);
    pixels[row] = 0;
    if (!filter) continue;
    for (let i = row + 1; i < row + stride; i++) {
      const left = i > row + channels ? pixels[i - channels] : 0;
      const up = row ? pixels[i - stride] : 0;
      const corner = row && i > row + channels ? pixels[i - stride - channels] : 0;
      switch (filter) {
        case 1:
          pixels[i] += left;
          break;
        case 2:
          pixels[i] += up;
          break;
        case 3:
          pixels[i] += Math.floor((left + up) / 2);
          break;
        case 4:
          pixels[i] += paeth(left, up, corner);
          break;
      }
    }
  }
  // A thick ring close to the point hides the label of a small button, and the judge then guesses.
  const radius = Math.min(72, Math.max(x, width - 1 - x, y, height - 1 - y));
  const inner = Math.floor((radius * 66) / 72);
  const outerBand = Math.floor((radius * 70) / 72);
  for (let py = Math.max(0, y - radius); py <= Math.min(height - 1, y + radius); py++) {
    for (let px = Math.max(0, x - radius); px <= Math.min(width - 1, x + radius); px++) {
      const distance = (px - x) ** 2 + (py - y) ** 2;
      if (distance < inner ** 2 || distance > radius ** 2) continue;
      const i = py * stride + 1 + px * channels;
      pixels.fill(255, i, i + channels);
      if (distance < outerBand ** 2) pixels[i + 1] = 0;
    }
  }
  return {
    width,
    height,
    png: Buffer.concat([
      signature,
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(pixels)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  };
}
