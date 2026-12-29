import { randomBytes } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import {
  decodedFromGzip,
  HOLD_GZIP_BYTES,
  heldBuffer,
  heldBuffers,
  heldBytes,
  holdPages,
  holdPayload,
} from "../held.js";

describe("held payloads", () => {
  test("a payload up to 1 MiB is kept as fetched", async () => {
    const buffer = Buffer.alloc(HOLD_GZIP_BYTES, "a");
    const held = await holdPayload(buffer);
    // Compared by identity: a deep compare walks the mebibyte byte by byte,
    // seconds on a busy CI runner.
    expect(held.data).toBe(buffer);
    expect(held.gzipped).toBe(false);
    expect(held.bytes).toBe(HOLD_GZIP_BYTES);
    expect(await heldBuffer(held)).toBe(buffer);
  });

  test("a larger payload is kept gzipped and read back as fetched", async () => {
    const buffer = Buffer.from("id,status\n".repeat(200_000));
    const held = await holdPayload(buffer);
    expect(held.gzipped).toBe(true);
    expect(held.bytes).toBe(buffer.length);
    expect(held.data.length).toBeLessThan(buffer.length / 10);
    expect((await heldBuffer(held)).equals(buffer)).toBe(true);
  });

  test("a role's payloads read back in order and count their fetched bytes", async () => {
    const big = Buffer.from("x".repeat(2 * HOLD_GZIP_BYTES));
    const small = Buffer.from("[]");
    const held = [await holdPayload(big), await holdPayload(small)];
    expect(heldBytes(held)).toBe(big.length + small.length);
    const back = await heldBuffers(held);
    expect(back.map((b) => b.length)).toEqual([big.length, small.length]);
    expect(back[1]).toBe(small);
  });
});

describe("held pages", () => {
  const page = Buffer.alloc(512 * 1024, "a");

  test("keeps a short walk and tiny tail pages as fetched", async () => {
    const short = await holdPages([page, page]);
    expect(short.every((p) => p.data === page)).toBe(true);
    const tail = Buffer.from("[]");
    const pages = Array<Buffer>(16).fill(page);
    const held = await holdPages([...pages, tail]);
    expect(held.at(-1)?.data).toBe(tail);
    const restored = await heldBuffers(held);
    expect(restored[0]?.equals(page)).toBe(true);
    expect(restored[0]?.buffer.byteLength).toBe(page.length);
    expect(restored.at(-1)).toBe(tail);
  });

  test("stops spending CPU on a batch that does not compress", async () => {
    const noise = randomBytes(page.length);
    const held = await holdPages([noise, ...Array<Buffer>(16).fill(page)]);
    expect(held[0]?.data).toBe(noise);
    expect(held.at(-1)?.data).toBe(page);
  });

  test("caps extra compression per walk and reuses gzip bytes from the publisher", async () => {
    const body = Buffer.alloc(1024 * 1024, "x");
    const gzip = gzipSync(body);
    const pages = Array<Buffer>(65).fill(decodedFromGzip(body, gzip));
    const held = await holdPages(pages);
    expect(held[0]?.data.equals(gzip)).toBe(true);
    expect(held[63]?.gzipped).toBe(true);
    expect(held[64]?.data).toBe(body);
  });

  test("cancels during compression without returning a partial batch", async () => {
    const controller = new AbortController();
    const pending = holdPages(Array<Buffer>(16).fill(page), controller.signal);
    await setImmediate();
    controller.abort(new Error("stop retaining pages"));
    await expect(pending).rejects.toThrow("stop retaining pages");
  });
});
