import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync, zstdDecompressSync } from "node:zlib";
import { WINDOW_BYTES } from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  createFetchState,
  type LookupFn,
} from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { clearReferenceCaches } from "../pipeline/reference.js";
import { createRawArchive, type RawArchive } from "../raw/archive.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { testImporters } from "./helpers/importers.js";
import { useTestSql } from "./helpers/integration-sql.js";

const FIXTURES = path.resolve(
  import.meta.dirname,
  "../../../../packages/roads/src/__tests__/fixtures",
);
const NDW = readFileSync(path.join(FIXTURES, "ndw/actueel_beeld.xml"));
const DRIVEBC = readFileSync(path.join(FIXTURES, "drivebc/events.json"));
const FLOW = readFileSync(path.join(FIXTURES, "ndw-flow/trafficspeed.xml"));
const SITES = readFileSync(path.join(FIXTURES, "ndw-flow/measurement_site_table.xml"));
const fakeLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

const feed = (id: string, over: Partial<CatalogFeed> = {}): CatalogFeed => ({
  ...repoFeed(id),
  ...over,
});
const affirmed = {
  display: true,
  redistribution: true,
  derivedRedistribution: true,
  commercialUse: true,
  attributionRequired: false,
  changeNotice: false,
  retention: true,
  shareAlike: false,
};

let sql: postgres.Sql;
let dir: string;
let raw: RawArchive;

useTestSql((client) => {
  sql = client;
});

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "oc-raw-"));
  raw = createRawArchive(sql, { dir });
  clearReferenceCaches();
  await sql`TRUNCATE conditions.raw_payload, conditions.source_poll_attempt`;
  return () => rmSync(dir, { recursive: true, force: true });
});

/** The readers of the checkout, on any host: the reference stands in for a native one. */
const readers = testImporters();
afterAll(() => readers.close());

const poll = (src: CatalogFeed, serve: (url: string) => Buffer, archive = raw) =>
  runSource(src, {
    sql,
    fetch: (async (url: string | URL | Request) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      return new Response(new Uint8Array(serve(href)));
    }) as typeof fetch,
    now: () => new Date().toISOString(),
    lookup: fakeLookup,
    importers: readers,
    raw: archive,
  });

async function payloads() {
  return sql<
    { tier: string; seen_count: number; fetch_id: string; storage_key: string; bytes_raw: string }[]
  >`
    SELECT tier, seen_count, fetch_id, storage_key, bytes_raw FROM conditions.raw_payload
    ORDER BY tier`;
}

describe("raw payload capture", () => {
  it("archives each distinct response once, under the poll that first fetched it", async () => {
    const ndw = feed("nl-ndw-events");
    expect((await poll(ndw, () => NDW)).error).toBeUndefined();
    expect((await poll(ndw, () => NDW)).error).toBeUndefined();
    const attempts = await sql<{ id: string; finished_at: Date | null; outcome: string }[]>`
      SELECT id, finished_at, outcome FROM conditions.source_poll_attempt ORDER BY id`;
    expect(attempts).toHaveLength(2);
    expect(attempts.every((a) => a.finished_at !== null && a.outcome !== "running")).toBe(true);
    const [row] = await payloads();
    expect(row).toMatchObject({
      tier: "situation",
      seen_count: 2,
      fetch_id: attempts[0]!.id,
      bytes_raw: String(NDW.length),
    });
    expect(zstdDecompressSync(readFileSync(path.join(dir, row!.storage_key)))).toEqual(NDW);
  }, 60_000);

  it("keeps only the hot window of a source whose terms do not affirm retention", async () => {
    const unsaid = feed("ca-bc-drivebc-events", { rights: { ...affirmed, retention: null } });
    await poll(unsaid, () => DRIVEBC);
    expect((await payloads()).map((p) => p.tier)).toEqual(["hot"]);
  });

  it("keeps nothing of a source whose terms forbid retention", async () => {
    const forbidden = feed("nl-ndw-events", { rights: { ...affirmed, retention: false } });
    expect((await poll(forbidden, () => NDW)).error).toBeUndefined();
    expect(await payloads()).toEqual([]);
  });

  it("archives a streamed flow document and its site table as a reference payload", async () => {
    const flow = feed("nl-ndw-flow", { rights: affirmed });
    // Both are published gzipped; the archive holds the decoded document.
    const result = await poll(flow, (url) =>
      gzipSync(url === flow.endpoints["sites"]?.url ? SITES : FLOW),
    );
    expect(result.error).toBeUndefined();
    const rows = await payloads();
    expect(rows.map((p) => [p.tier, p.bytes_raw])).toEqual([
      ["observation", String(FLOW.length)],
      ["reference", String(SITES.length)],
    ]);
  });

  it("keeps nothing of a stream that breaks off mid-download", async () => {
    const flow = feed("nl-ndw-flow", { rights: affirmed });
    // The download must finish before the archive opens. Fail on the read
    // after the first packet, independently of the archive writer.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(gzipSync(FLOW).subarray(0, 200)));
      },
      pull(controller) {
        controller.error(new Error("upstream reset the stream"));
      },
    });
    const result = await runSource(flow, {
      sql,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (href === flow.endpoints["sites"]?.url)
          return new Response(new Uint8Array(gzipSync(SITES)));
        return new Response(body);
      }) as typeof fetch,
      now: () => new Date().toISOString(),
      lookup: fakeLookup,
      importers: readers,
      raw,
    });
    expect(result.error).toContain("upstream reset the stream");
    expect((await payloads()).map((p) => p.tier)).toEqual(["reference"]);
    const leftovers = readdirSync(path.join(dir, "nl-ndw-flow")).filter((f) =>
      f.startsWith(".tmp-"),
    );
    expect(leftovers).toEqual([]);
    const attempts = await sql<{ outcome: string; finished_at: Date | null }[]>`
      SELECT outcome, finished_at FROM conditions.source_poll_attempt`;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.outcome).toBe("failed");
    expect(attempts[0]!.finished_at).not.toBeNull();
  });

  it("discards a partial archive when the parser stops reading before EOF", async () => {
    const times = feed("nl-ndw-traveltimes", { rights: affirmed });
    const routes = readFileSync(path.join(FIXTURES, "ndw-travel-times/routes.xml"));
    // A wrong publication fails in the first decoded chunk. The rest is far more
    // than may be on its way to a reader that takes nothing more.
    const invalid = Buffer.from(`<payload>${" ".repeat(4 * WINDOW_BYTES)}</payload>`);
    let written = 0;
    const result = await poll(
      times,
      (url) => gzipSync(url === times.endpoints["sites"]?.url ? routes : invalid),
      {
        ...raw,
        async writer(meta) {
          const writer = await raw.writer(meta);
          if (!writer || meta.tier !== "observation") return writer;
          return {
            ...writer,
            write(chunk) {
              written += chunk.length;
              return writer.write(chunk);
            },
          };
        },
      },
    );
    expect(result.error).toContain("a payload of no namespace is none of");
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThan(invalid.length);
    expect((await payloads()).map((p) => p.tier)).toEqual(["reference"]);
    expect(readdirSync(path.join(dir, times.id)).filter((f) => f.startsWith(".tmp-"))).toEqual([]);
  });

  it("closes the attempt as failed when a poll throws", async () => {
    // The database drops the poll's read of its previous row count, which nothing in the poll catches.
    const failing = new Proxy(sql, {
      apply(target, self, args) {
        const strings = args[0] as readonly string[] | undefined;
        if (
          Array.isArray(strings) &&
          /SELECT\s+last_row_count\b[^;]*?\bFROM\s+conditions\.source_status\b/i.test(
            strings.join(""),
          )
        ) {
          return Promise.reject(new Error("connection terminated"));
        }
        return Reflect.apply(target, self, args);
      },
    });
    await expect(
      runSource(feed("ca-bc-drivebc-events"), {
        sql: failing,
        fetch: (async () => new Response(new Uint8Array(DRIVEBC))) as typeof fetch,
        now: () => new Date().toISOString(),
        lookup: fakeLookup,
        raw,
      }),
    ).rejects.toThrow("connection terminated");
    const attempts = await sql<{ outcome: string; finished_at: Date | null; error: string }[]>`
      SELECT outcome, finished_at, error FROM conditions.source_poll_attempt`;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ outcome: "failed", error: "connection terminated" });
    expect(attempts[0]!.finished_at).not.toBeNull();
  });

  it("never fails a poll when archiving fails", async () => {
    const broken = createRawArchive(sql, {
      dir,
      sink: {
        begin: async () => {
          throw new Error("disk full");
        },
      },
    });
    expect((await poll(feed("nl-ndw-events"), () => NDW, broken)).error).toBeUndefined();
    expect(await payloads()).toEqual([]);
  });
});

describe("PUN shards reused after a failed poll", () => {
  const pun = feed("it-agid-pun-charging");
  const capture = JSON.parse(
    readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../packages/charging/src/__tests__/fixtures/pun-uta.json",
      ),
      "utf8",
    ),
  );
  const shard = (punti: unknown[]) => Buffer.from(JSON.stringify({ ...capture, punti }));
  const first = shard(capture.punti.slice(0, 9));
  const second = shard(capture.punti.slice(9));

  /** Polls a two-shard mirror; without a served second shard, its request fails. */
  async function pollPun(
    fetchState: ReturnType<typeof createFetchState>,
    listed: Buffer,
    served?: Buffer,
    archive: RawArchive | null = raw,
  ) {
    const asked: string[] = [];
    const files = [first, listed].map((body, i) => ({
      key: `pun/09209${i}.json`,
      size: body.length,
      md5: createHash("md5").update(body).digest("hex"),
    }));
    const manifest = JSON.stringify({
      sources: { pun: { status: "ok", last_run: "2026-11-06T07:08:53Z", files } },
    });
    const result = await runSource(pun, {
      sql,
      fetchState,
      env: {},
      fetch: (async (input: string | URL | Request) => {
        const name = new URL(String(input)).pathname.split("/").at(-1)!;
        asked.push(name);
        if (name === "manifest.json") return new Response(manifest);
        const body = name === "092090.json" ? first : served;
        return new Response(body ? new Uint8Array(body) : null, { status: body ? 200 : 404 });
      }) as typeof fetch,
      now: () => new Date().toISOString(),
      lookup: fakeLookup,
      ...(archive ? { raw: archive } : {}),
    });
    return { result, asked };
  }

  const sha256 = (body: Buffer) => createHash("sha256").update(body).digest("hex");

  /** How many times each poll's history lists a response, oldest poll first. */
  async function listings(body: Buffer) {
    const polls = await sql<{ payload_hashes: string[] | null }[]>`
      SELECT payload_hashes FROM conditions.source_poll_attempt ORDER BY id`;
    return polls.map((p) => (p.payload_hashes ?? []).filter((h) => h === sha256(body)).length);
  }

  const archived = (body: Buffer) => sql<
    { fetch_id: string; seen_count: number; first: Date; last: Date }[]
  >`
    SELECT fetch_id, seen_count, first_fetched_at AS first, last_seen_at AS last
      FROM conditions.raw_payload
     WHERE hash = ${sha256(body)}`;

  it.each([
    ["an interrupted download", second, undefined],
    [
      "a failure after capture",
      shard([{ ...capture.punti[9], id_evse: null }]),
      shard([{ ...capture.punti[9], id_evse: null }]),
    ],
  ])(
    "archives the reused shard once, under the poll that received it: %s",
    async (_, listed, served) => {
      const state = createFetchState();
      const failed = await pollPun(state, listed, served);
      expect(failed.asked).toContain("092090.json");
      expect(failed.result.outcome).not.toBe("changed");
      const before = await archived(first);
      const retry = await pollPun(state, second, second);
      expect(retry.asked).toEqual(["manifest.json", "092091.json", "manifest.json"]);
      expect(retry.result.outcome).toBe("changed");
      const [live] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM conditions.feature
         WHERE source_id = ${pun.id} AND tombstoned_at IS NULL`;
      expect(live?.n).toBe(18);

      const attempts = await sql<{ id: string; at: Date }[]>`
        SELECT id, attempted_at AS at FROM conditions.source_poll_attempt ORDER BY id`;
      expect(attempts).toHaveLength(2);
      expect(before).toEqual([
        { fetch_id: attempts[0]!.id, seen_count: 1, first: attempts[0]!.at, last: attempts[0]!.at },
      ]);
      expect(await archived(first)).toEqual(before);
      expect(await listings(first)).toEqual([1, 0]);
      expect(await archived(second)).toMatchObject([{ fetch_id: attempts[1]!.id, seen_count: 1 }]);
    },
    60_000,
  );

  it("lists the reused shard under the poll that received it with raw capture off", async () => {
    const state = createFetchState();
    expect((await pollPun(state, second, undefined, null)).result.outcome).not.toBe("changed");
    const retry = await pollPun(state, second, second, null);
    expect(retry.asked).toEqual(["manifest.json", "092091.json", "manifest.json"]);
    expect(await listings(first)).toEqual([1, 0]);
    expect(await listings(second)).toEqual([0, 1]);
    expect(await payloads()).toEqual([]);
  }, 60_000);
});
