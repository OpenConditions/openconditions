import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { gzipSync } from "node:zlib";
import { digestPayload } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { decode } from "../importers/decode.js";
import { importers } from "../importers/installed.js";
import { fetchStreamedBody, streamFeed } from "../pipeline/measured-data.js";
import { clearReferenceCaches, loadReference } from "../pipeline/reference.js";
import { isTransientSocketError, withStreamRetry } from "../pipeline/stream-retry.js";
import { repoFeed, testFeed } from "./helpers/catalog.js";

/** undici's real shape for a mid-stream drop: `terminated` wrapping UND_ERR_SOCKET. */
function terminatedError(): Error {
  const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  return new TypeError("terminated", { cause });
}

/**
 * A Readable that errors on first read, mimicking undici's `SocketError: other
 * side closed` when an upstream drops a large gzipped download mid-stream.
 *
 * Pre-fix the streaming consumers wired the body via `source.pipe(gunzip)`, which
 * does NOT forward the source's 'error' — so this would surface as an unhandled
 * 'error' event and crash the whole process (these tests would abort, not fail).
 * The fix forwards it so the error is caught and handled gracefully.
 */
function erroringStream(): Readable {
  return new Readable({
    read() {
      this.destroy(new Error("other side closed"));
    },
  });
}

/** A response whose body breaks off on first read, as undici's does on a dropped socket. */
function erroringResponse(): Response {
  return new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(new Error("other side closed"));
      },
    }),
    { status: 200 },
  );
}

const NDW_TIMES = repoFeed("nl-ndw-traveltimes");
const FACTS = { fetchedAt: new Date(0).toISOString(), cadenceSec: 60 };

describe("streaming feed error handling", () => {
  it("loadReference catches a mid-stream source error and falls back (no crash)", async () => {
    clearReferenceCaches();
    const feed = testFeed({
      id: "test-flow",
      product: "traveltimes",
      format: "datex2-travel-times",
      homepage: "https://example.test",
      endpoints: {
        main: { url: "http://example.test/measured.xml", cadenceSec: 60 },
        sites: {
          url: "http://example.test/site.xml.gz",
          gzip: true,
          decoder: "datex2-travel-time-routes",
          cadenceSec: 21600,
        },
      },
    });

    const map = await loadReference(
      feed,
      "sites",
      (async () => erroringResponse()) as unknown as typeof fetch,
      () => 0,
    );
    // The error is caught; with no prior cache there is nothing to fall back to.
    expect(map).toBeUndefined();
  });

  it("rejects (does not crash) on a mid-stream source error, after fetching it again", async () => {
    let requests = 0;
    await expect(
      fetchStreamedBody(NDW_TIMES, async () => {
        requests++;
        return erroringStream();
      }),
    ).rejects.toThrow("other side closed");
    expect(requests).toBe(3);
  });

  it("rejects a download that broke off without a socket error", async () => {
    const whole = gzipSync(Buffer.alloc(100_000, "<site/>"));
    await expect(
      fetchStreamedBody(NDW_TIMES, async () => Readable.from([whole.subarray(0, -20)])),
    ).rejects.toThrow(/unexpected end of file/);
  });
});

describe("streamed payload digest", () => {
  it("hashes the decoded document on its way to the parser", async () => {
    const fixture = (name: string) =>
      readFileSync(
        new URL(
          `../../../../packages/roads/src/__tests__/fixtures/ndw-travel-times/${name}.xml`,
          import.meta.url,
        ),
      );
    const xml = fixture("readings");
    const { reference: routes } = await decode(importers(), {
      feed: NDW_TIMES,
      mode: "reference",
      facts: FACTS,
      table: { role: "sites", decoder: "datex2-travel-time-routes" },
      document: { body: fixture("routes"), gzip: false, url: "https://example.test/routes.xml" },
    });
    const body = NDW_TIMES.endpoints["main"]?.gzip ? gzipSync(xml) : xml;
    const { decoded, payload } = await streamFeed(
      importers(),
      NDW_TIMES,
      await fetchStreamedBody(NDW_TIMES, async () => Readable.from([body])),
      {
        facts: { ...FACTS, fetchedAt: "2026-12-29T19:28:37.000Z" },
        reference: { sites: { decoder: "datex2-travel-time-routes", table: routes! } },
      },
    );
    expect(decoded.output.observations.length).toBeGreaterThan(0);
    expect(payload.sha256).toBe(digestPayload("", xml).sha256);
    expect(payload.bytes).toBe(xml.length);
  });

  it.each([true, false])(
    "holds a body small and knows its decoded size and fetch time (gzip: %s)",
    async (gzip) => {
      const xml = Buffer.alloc(5_000_000, "<siteMeasurements/>");
      const feed = { ...NDW_TIMES, endpoints: { main: { ...NDW_TIMES.endpoints["main"]!, gzip } } };
      const times = ["2026-12-29T19:00:00.000Z", "2026-12-29T19:00:09.000Z"];
      let requests = 0;
      const body = await fetchStreamedBody(
        feed,
        // The first connection drops half-way: the document is of the second request.
        async () =>
          requests++ === 0 ? erroringStream() : Readable.from([gzip ? gzipSync(xml) : xml]),
        () => times[requests]!,
      );
      expect(body).toMatchObject({ bytes: xml.length, fetchedAt: times[1] });
      expect(await buffer(body.open())).toEqual(xml);
    },
  );
});

describe("withStreamRetry", () => {
  it("retries a transient socket drop with a fresh attempt and succeeds", async () => {
    let calls = 0;
    const result = await withStreamRetry(
      async () => {
        calls += 1;
        if (calls < 2) throw terminatedError();
        return "ok";
      },
      "test-feed",
      { baseDelayMs: 0 },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(2);
  });

  it("gives up after the retry budget and rethrows the transient error", async () => {
    let calls = 0;
    await expect(
      withStreamRetry(
        async () => {
          calls += 1;
          throw terminatedError();
        },
        "test-feed",
        { retries: 2, baseDelayMs: 0 },
      ),
    ).rejects.toThrow(/terminated/);
    expect(calls).toBe(3); // initial attempt + 2 retries
  });

  it("does not retry a non-transient error (throws on the first attempt)", async () => {
    let calls = 0;
    await expect(
      withStreamRetry(
        async () => {
          calls += 1;
          throw new Error("HTTP 500 fetching x");
        },
        "test-feed",
        { baseDelayMs: 0 },
      ),
    ).rejects.toThrow("HTTP 500");
    expect(calls).toBe(1);
  });
});

describe("isTransientSocketError", () => {
  it("recognizes undici terminated / UND_ERR_SOCKET through the cause chain", () => {
    expect(isTransientSocketError(terminatedError())).toBe(true);
    expect(isTransientSocketError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(
      true,
    );
    expect(isTransientSocketError(new Error("socket hang up"))).toBe(true);
  });

  it("does not treat HTTP status, decompression-cap, or parse errors as transient", () => {
    expect(isTransientSocketError(new Error("HTTP 503 fetching x"))).toBe(false);
    expect(isTransientSocketError(new Error("decompressed stream exceeded 512 bytes"))).toBe(false);
    expect(isTransientSocketError(new Error("invalid XML"))).toBe(false);
  });
});
