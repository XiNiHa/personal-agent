import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { markPoint } from "./png-mark.ts";

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const size = Buffer.alloc(4),
    crc = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, crc]);
}

function sample(color = 2, depth = 8, interlace = 0, filter?: number, width = 65) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(5, 4);
  header.set([depth, color, 0, 0, interlace], 8);
  const channels = color === 6 ? 4 : 3;
  const rows = [];
  for (let y = 0; y < 5; y++) {
    const row = Buffer.alloc(65 * channels + 1);
    row[0] = filter ?? y;
    for (let x = 0; x < 65; x++) {
      const value = x + y + 1,
        left = x ? value - 1 : 0,
        up = y ? value - 1 : 0;
      const predictor = [0, left, up, Math.floor((left + up) / 2), x ? left : up][y];
      row.fill(value - predictor, 1 + x * channels, 1 + (x + 1) * channels);
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("RGB and RGBA scanlines unfilter before the two opaque bands are drawn", () => {
  for (const channels of [3, 4]) {
    const { width, height, png } = markPoint(sample(channels === 3 ? 2 : 6), 32, 2);
    assert.deepEqual([width, height], [65, 5]);
    const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    const stride = width * channels + 1;
    for (let y = 0; y < height; y++) {
      assert.equal(pixels[y * stride], 0);
      for (let x = 0; x < width; x++) {
        const offset = y * stride + 1 + x * channels;
        const radius = Math.hypot(x - 32, y - 2);
        const expected =
          radius < 29 || radius > 32
            ? Array(channels).fill(x + y + 1)
            : [255, radius < 31 ? 0 : 255, 255, 255].slice(0, channels);
        assert.deepEqual([...pixels.subarray(offset, offset + channels)], expected);
      }
    }
  }
});

test("a full-size ring leaves the 65 pixels around the point as they were", () => {
  const size = 151,
    header = Buffer.alloc(13),
    row = Buffer.alloc(size * 3 + 1, 7);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  row[0] = 0;
  const { png } = markPoint(
    Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(Buffer.concat(Array<Buffer>(size).fill(row)))),
      chunk("IEND", Buffer.alloc(0)),
    ]),
    75,
    75,
  );
  const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  const at = (distance: number) => {
    const offset = 75 * (size * 3 + 1) + 1 + (75 + distance) * 3;
    return [...pixels.subarray(offset, offset + 3)];
  };
  for (const distance of [0, 65, 73]) assert.deepEqual(at(distance), [7, 7, 7]);
  for (const distance of [66, 69]) assert.deepEqual(at(distance), [255, 0, 255]);
  for (const distance of [70, 72]) assert.deepEqual(at(distance), [255, 255, 255]);
});

test("invalid points, unsupported formats, excessive dimensions and corrupt chunks fail", () => {
  const png = sample(),
    corrupt = Buffer.from(png);
  corrupt[41] ^= 1;
  for (const invalid of [
    corrupt,
    png.subarray(1),
    png.subarray(0, -1),
    sample(3),
    sample(6, 16),
    sample(2, 8, 1),
    sample(2, 8, 0, 5),
    sample(2, 8, 0, 0, 10_000_000),
  ])
    assert.throws(() => markPoint(invalid, 1, 1));
  for (const [x, y] of [
    [-1, 0],
    [0, 5],
    [65, 0],
    [1.5, 2],
  ])
    assert.throws(() => markPoint(png, x, y));
});
