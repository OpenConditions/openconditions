import type { SlotDescriptor } from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  type FeedDefinition,
  NO_CREDENTIALS,
  toCatalogFeed,
} from "@openconditions/ingest-framework";
import { afterAll, describe, expect, it } from "vitest";
import { decode } from "../importers/decode.js";
import { SLOTS } from "../importers/registry.js";
import { endpointUrls, plainPayloads } from "../pipeline/facts.js";
import { compileTable, testImporters } from "./helpers/importers.js";
import * as border from "./skip-reasons/border.js";
import * as cameras from "./skip-reasons/cameras.js";
import * as charging from "./skip-reasons/charging.js";
import * as fuel from "./skip-reasons/fuel.js";
import * as hazards from "./skip-reasons/hazards.js";
import * as layouts from "./skip-reasons/layouts.js";
import * as others from "./skip-reasons/others.js";
import * as parking from "./skip-reasons/parking.js";
import * as roadsEvents from "./skip-reasons/roads-events.js";
import * as roadsFlow from "./skip-reasons/roads-flow.js";
import type { SkipExemptions, SkipSample, SkipSamples } from "./skip-reasons/sample.js";
import * as vehicles from "./skip-reasons/vehicles.js";
import * as weather from "./skip-reasons/weather.js";

/**
 * Every format of every domain must report what it drops, and why.
 *
 * A dropped record, or a value a parser cannot read, leaves no trace in what
 * the parser publishes: a feed losing every record to a renamed field looks
 * exactly like a quiet one. The skip counters make the loss visible, but only
 * where a parser records them, and a forgotten counter is as invisible as the
 * loss itself. So this gate denies by default: a format with neither a sample
 * below nor a written exemption fails, and each sample, a poll holding exactly
 * one record to drop or one value to leave unread, must make its parser
 * report exactly that one skip under the expected reason.
 */
const GROUPS = [
  roadsEvents,
  roadsFlow,
  charging,
  parking,
  cameras,
  hazards,
  fuel,
  weather,
  vehicles,
  border,
  layouts,
];

function merged<T>(parts: readonly Readonly<Record<string, T>>[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      if (Object.hasOwn(out, key)) throw new Error(`${key} is listed twice`);
      out[key] = value;
    }
  }
  return out;
}

const SAMPLES: SkipSamples = merged([...GROUPS.map((g) => g.SAMPLES), others.SAMPLES]);
const EXEMPT: SkipExemptions = merged(GROUPS.map((g) => g.EXEMPT));

const importers = testImporters();
afterAll(() => importers.close());

const FETCHED_AT = "2026-07-31T12:00:00Z";

/** A feed of the format as the loader resolves one, with the sample's own fields. */
function feedOf(key: string, format: SlotDescriptor, sample: SkipSample): CatalogFeed {
  const [domain] = key.split("/") as [string];
  const definition = {
    operator: "skipgate",
    qualifier: format.id.replace(/[^a-z0-9]+/g, "-"),
    product: format.products[0],
    name: `Skip gate ${key}`,
    format: format.id,
    tier: "authoritative",
    endpoints: Object.fromEntries(
      Object.keys(format.roles).map((role) => [
        role,
        { url: `https://example.test/${role}`, cadenceSec: 300 },
      ]),
    ),
    freshnessWindowSec: 900,
    license: "CC0-1.0",
    attribution: "test",
    privacyUrl: "https://example.test/privacy",
    ...sample.feed,
  } as FeedDefinition;
  const feed = toCatalogFeed(definition, {
    domain,
    region: "xx",
    file: `feeds/${domain}/xx.jsonc`,
    maintainers: [],
  });
  return { ...feed, ...sample.feed, id: `skipgate-${key.replace("/", "-")}` } as CatalogFeed;
}

/** Every place on earth, for a format read by cell. */
const EVERYWHERE = { id: "1/0/0", west: -180, south: -90, east: 180, north: 90 };

/** The sample decoded by its format's installed reader, as a poll or a cell read decodes it. */
async function parseSample(key: string, sample: SkipSample) {
  const slot = SLOTS.get(key)!;
  const feed = feedOf(key, slot, sample);
  const payloads = Object.fromEntries(
    Object.entries(sample.payloads).map(([role, bodies]) => [
      role,
      (typeof bodies === "string" ? [bodies] : bodies).map((b) => Buffer.from(b)),
    ]),
  );
  const { digest } = await importers.artifact(`${feed.domain}/${slot.family}`);
  const [document] = payloads["main"] ?? [];
  const mode = (["full", "cell", "stream"] as const).find((m) => slot.modes.includes(m));
  if (mode === undefined) throw new Error(`${key} has no decode of a sample`);
  const { output, skipped } = await decode(importers, {
    feed,
    mode,
    facts: {
      fetchedAt: FETCHED_AT,
      cadenceSec: 300,
      cell: EVERYWHERE,
      endpointUrls: endpointUrls(feed, NO_CREDENTIALS),
      payloadEvidence: {},
    },
    ...(mode === "stream" && document !== undefined
      ? { document: { body: document, gzip: false, url: "https://example.test/main" } }
      : { payloads: plainPayloads(payloads) }),
    reference: Object.fromEntries(
      Object.entries(sample.reference ?? {}).map(([role, table]) => [
        role,
        { decoder: slot.roles[role]!.decoders![0]!, table: compileTable(table, digest) },
      ]),
    ),
  });
  return { output, skipped };
}

// The first sample of a family builds and starts its reader.
describe("every format reports its skips by reason", { timeout: 60_000 }, () => {
  it("every format has a sample or an exemption", () => {
    const missing = [...SLOTS.keys()].filter((key) => !(key in SAMPLES) && !(key in EXEMPT));
    expect(missing, `add a sample or a written exemption for: ${missing.join(", ")}`).toEqual([]);
  });

  it("names only formats the registry holds, each in one list", () => {
    const listed = [...Object.keys(SAMPLES), ...Object.keys(EXEMPT)];
    expect(listed.filter((key) => !SLOTS.has(key))).toEqual([]);
    expect(listed.filter((key, i) => listed.indexOf(key) !== i)).toEqual([]);
  });

  it.each(Object.keys(SAMPLES).filter((key) => SLOTS.has(key)))(
    "%s reports exactly its sample's skip",
    async (key) => {
      const sample = SAMPLES[key]!;
      const { output, skipped } = await parseSample(key, sample);
      expect(skipped, `${key} should report one ${sample.reason} skip`).toEqual({
        [sample.reason]: 1,
      });
      // A skip is counted once: never again among the parse's own rejected records.
      expect(output.rejected ?? 0, `${key} counts the skip as rejected too`).toBe(0);
    },
  );
});
