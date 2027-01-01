import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { camerasReaders } from "@openconditions/cameras/test/readers";
import { chargingReaders } from "@openconditions/charging/test/readers";
import {
  type CatalogFeed,
  drainSkipped,
  type FeedPayloads,
  type ParseContext,
} from "@openconditions/ingest-framework";
import { parkingReaders } from "@openconditions/parking/test/readers";
import { roadsReaders } from "@openconditions/roads/test/readers";
import { afterAll, describe, expect, it } from "vitest";
import { inspectSnapshotCompleteness } from "../importers/child/snapshot-inspection.js";
import { decode } from "../importers/decode.js";
import type { ImporterRunner } from "../importers/runner.js";
import { plainPayloads } from "../pipeline/facts.js";
import { repoFeed } from "./helpers/catalog.js";
import { readCompiled, testImporters } from "./helpers/importers.js";

const fixture = (path: string) =>
  readFileSync(new URL(`../../../../packages/${path}`, import.meta.url));

const facts = { fetchedAt: "2026-10-13T20:00:00.000Z", cadenceSec: 300 };
const importers = testImporters();
afterAll(() => importers.close());

/** A value as it reads after crossing to or from a child. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type Readers = Readonly<
  Record<string, { parse(feed: never, payloads: FeedPayloads, ctx: ParseContext): object }>
>;

/** The same decode by the reader itself, called in this process. */
function inProcess(readers: Readers, feed: CatalogFeed, payloads: FeedPayloads) {
  drainSkipped(feed.id);
  const { statusIndex: _, ...output } = readers[feed.format]!.parse(feed as never, payloads, {
    ...facts,
    reference: {},
  }) as Record<string, unknown>;
  return {
    output: plain(output),
    inspection: inspectSnapshotCompleteness(feed, payloads["main"] ?? []),
    skipped: drainSkipped(feed.id),
    importer: expect.stringMatching(/^[0-9a-f]{64}$/),
  };
}

const full = (feed: CatalogFeed, payloads: FeedPayloads, at = facts.fetchedAt) =>
  decode(importers, {
    feed,
    mode: "full",
    facts: { ...facts, fetchedAt: at },
    payloads: plainPayloads(payloads),
  });

// The first decode of a family builds and starts its reader.
describe("a decode in a child is the reader's own", { timeout: 60_000 }, () => {
  it("for a register, held gzipped or as fetched", async () => {
    const feed = repoFeed("de-bnetza-charging");
    const main = [fixture("charging/src/__tests__/fixtures/bnetza.csv")];
    const expected = inProcess(chargingReaders, feed, { main });
    expect((expected.output as { features: unknown[] }).features.length).toBeGreaterThan(0);
    expect(await full(feed, { main })).toEqual(expected);
    const held = await decode(importers, {
      feed,
      mode: "full",
      facts,
      payloads: {
        main: main.map((data) => ({ data: gzipSync(data), gzipped: true, bytes: data.length })),
      },
    });
    expect(held).toEqual(expected);
  });

  it("for a complete snapshot, with its inspection and what it dropped", async () => {
    const feed = repoFeed("nl-ndw-events");
    const main = [fixture("roads/src/__tests__/fixtures/ndw/actueel_beeld.xml")];
    const expected = inProcess(roadsReaders, feed, { main });
    expect(expected.inspection.complete).toBe(true);
    expect(await full(feed, { main })).toEqual(expected);
  });

  it("for live states read through the index of the last full decode", async () => {
    const feed = repoFeed("fr-irve-charging");
    const file = (name: string) => [fixture(`charging/src/__tests__/fixtures/irve-${name}.csv`)];
    const payloads = { main: file("static"), status: file("dynamic"), tariffs: file("tariffs") };
    const irve = chargingReaders["irve"]!;
    const ctx = { ...facts, reference: {} };
    const whole = irve.parse(feed, payloads, ctx);
    const { statusIndex } = await full(feed, payloads);
    expect(readCompiled(statusIndex!)).toEqual(whole.statusIndex);
    drainSkipped(feed.id);
    const { observations, rejected } = irve.parseStatus!(
      feed,
      { status: payloads.status },
      ctx,
      whole.statusIndex!,
    );
    const read: number[] = [];
    const weighed: ImporterRunner = {
      ...importers,
      run: (artifact, request) => {
        read.push(request.bytes);
        return importers.run(artifact, request);
      },
    };
    const states = await decode(weighed, {
      feed,
      mode: "status",
      facts,
      payloads: plainPayloads({ status: payloads.status }),
      statusIndex: statusIndex!,
    });
    expect(states.output).toMatchObject({ observations: plain(observations), rejected });
    expect(states.output.observations).toHaveLength(observations.length);
    expect(states.output.features).toEqual([]);
    expect(states.skipped).toEqual(drainSkipped(feed.id));
    // The index is held compressed: its lane is picked by what it unpacks to.
    expect(read).toEqual([payloads.status[0]!.length + statusIndex!.data.length * 8]);
  });

  it("for DriveBC, whose snapshot must be qualified first", async () => {
    const original = repoFeed("ca-bc-drivebc-cameras");
    const main = [fixture("cameras/src/__tests__/fixtures/ca-bc-drivebc.csv")];
    const pending = { ...original.snapshot!, qualification: "pending" as const };
    await expect(full({ ...original, snapshot: pending }, { main })).rejects.toMatchObject({
      stage: "input",
      message: expect.stringMatching(/qualification pending/),
    });
    const feed = {
      ...original,
      snapshot: { ...pending, qualification: "qualified" as const, minimumRecords: 1 },
    };
    expect(await full(feed, { main })).toEqual(inProcess(camerasReaders, feed, { main }));
  });

  it("for a PUN bundle, whose closing manifest must be there", async () => {
    const body = fixture("charging/src/__tests__/fixtures/pun-uta.json");
    const manifest = Buffer.from(
      JSON.stringify({
        sources: {
          pun: {
            status: "ok",
            last_run: "2026-11-06T07:08:53Z",
            files: [
              {
                key: "pun/092090.json",
                size: body.length,
                md5: createHash("md5").update(body).digest("hex"),
              },
            ],
          },
        },
      }),
    );
    const feed = repoFeed("it-agid-pun-charging");
    // The two manifests are the same bytes, sent once and read twice.
    const main = [manifest, body, manifest];
    const decoded = await full(feed, { main });
    expect(decoded).toEqual(inProcess(chargingReaders, feed, { main }));
    expect(decoded.output.observations).toEqual([]);
    await expect(full(feed, { main: [manifest, body] })).rejects.toMatchObject({ stage: "decode" });
  });

  it("for Taipei, whose publication authority travels with it", async () => {
    const feed = repoFeed("tw-tpe-pma-parking");
    const file = (name: string) => [fixture(`parking/src/__tests__/fixtures/taipei-${name}.xml`)];
    const payloads = { sites: file("sites"), status: file("status") };
    const at = "2026-11-07T08:11:00Z";
    const { output } = await full(feed, payloads, at);
    expect(output.publication).toEqual({
      featuresComplete: false,
      offersComplete: false,
      statesComplete: false,
      sourcePublishedAt: "2026-11-07T08:10:00.000Z",
    });
    const own = parkingReaders["taipei"]!.parse(feed, payloads, {
      ...facts,
      fetchedAt: at,
      reference: {},
    });
    expect(output).toEqual(plain(own));
  });

  it("and tells a role that answered nothing from one the feed does not have", async () => {
    const feed = repoFeed("pl-eipa-charging");
    const file = (name: string) => [fixture(`charging/src/__tests__/fixtures/eipa-${name}.json`)];
    const payloads = {
      pools: file("pool"),
      stations: file("station"),
      points: file("point"),
      operators: file("operator"),
      dictionary: file("dictionary"),
    };
    const { statusIndex, ...decoded } = await full(feed, payloads);
    expect(statusIndex).toBeDefined();
    expect(decoded).toEqual(inProcess(chargingReaders, feed, payloads));
    expect(decoded.output.features.length).toBeGreaterThan(0);
    await expect(full(feed, { ...payloads, status: [] })).rejects.toThrow(/no records in status/);
  });

  it("refuses a feed whose requests are not the ones it was qualified for", async () => {
    const feed = { ...repoFeed("no-vegvesen-parking"), requestLimits: { perMinute: 1 } };
    await expect(full(feed, { main: [], inventory: [] })).rejects.toThrow(/qualif/);
  });
});
