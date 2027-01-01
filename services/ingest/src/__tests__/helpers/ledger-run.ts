import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { slotFacts } from "@openconditions/importer-contract";
import {
  type Catalog,
  type CatalogFeed,
  type DecodedRecords,
  digestPayload,
  type FeedDefinition,
  type HeldPayload,
  NO_CREDENTIALS,
  toCatalogFeed,
} from "@openconditions/ingest-framework";
import { bindOrdinary, slotOf } from "../../domains.js";
import {
  type Compiled,
  type DecodeRequest,
  type DecodeResult,
  decode,
} from "../../importers/decode.js";
import { acquire } from "../../importers/plan.js";
import { SLOTS } from "../../importers/registry.js";
import type { ImporterRunner } from "../../importers/runner.js";
import { endpointUrls, plainPayloads } from "../../pipeline/facts.js";
import type { Body, Call, Gives, PlannedCall, SlotEntry } from "../ledger/entry.js";
import { REPO_CATALOG } from "./catalog.js";

const PACKAGES = join(
  process.env["OPENCONDITIONS_QUALIFY_FIXTURES"] ?? join(import.meta.dirname, "../../../../.."),
  "packages",
);

export function bodyOf(body: Body): Buffer {
  if (Buffer.isBuffer(body)) return body;
  const [pkg, ...rest] = body.split("/") as [string, ...string[]];
  const path = join(PACKAGES, pkg, "src/__tests__/fixtures", ...rest);
  if (!existsSync(path)) throw new Error(`no fixture ${body}`);
  return readFileSync(path);
}

export function ledgerFeeds(catalog: Catalog, slots = SLOTS) {
  const feeds = new Map(
    [...catalog.feeds, ...catalog.disabled, ...catalog.discovered].map((feed) => [feed.id, feed]),
  );
  return { feeds, slots };
}
const FEEDS = ledgerFeeds(REPO_CATALOG);

/** The feed a call names, or one of its own whose endpoints are the slot's roles. */
export function feedOf(key: string, feed: Call["feed"], feeds = FEEDS): CatalogFeed {
  const [domain, format] = key.split("/") as [string, string];
  if (typeof feed === "string") {
    const known = feeds.feeds.get(feed);
    if (known === undefined) throw new Error(`the catalogue has no feed ${feed}`);
    if (known.domain !== domain || known.format !== format)
      throw new Error(`${feed} no longer exercises ${key}`);
    return known;
  }
  const slot = feeds.slots.get(key);
  const definition = {
    operator: "ledger",
    product: slot?.products[0],
    name: `Ledger ${key}`,
    format,
    tier: "authoritative",
    endpoints: Object.fromEntries(
      Object.keys(slot?.roles ?? {}).map((role) => [
        role,
        { url: `https://example.test/${role}`, cadenceSec: 300 },
      ]),
    ),
    freshnessWindowSec: 900,
    license: "CC0-1.0",
    attribution: "test",
    privacyUrl: "https://example.test/privacy",
    ...feed,
  } as FeedDefinition;
  const file = `feeds/${domain}/xx.jsonc`;
  const synthetic = {
    ...toCatalogFeed(definition, { domain, region: "xx", file, maintainers: [] }),
    ...feed,
  };
  if (slot && !SLOTS.has(key)) bindOrdinary(synthetic, slot);
  return synthetic;
}

const EVERYWHERE = { id: "1/0/0", west: -180, south: -90, east: 180, north: 90 };

const bodiesOf = (payloads: Call["payloads"]): Record<string, Buffer[]> =>
  Object.fromEntries(
    Object.entries(payloads).map(([role, bodies]) => [
      role,
      (typeof bodies === "string" || Buffer.isBuffer(bodies) ? [bodies] : bodies).map(bodyOf),
    ]),
  );

const requestOf = (feed: CatalogFeed, at: string, bodies: Record<string, Buffer[]>) => ({
  feed,
  facts: {
    fetchedAt: at,
    cadenceSec: feed.cadenceSec,
    cell: EVERYWHERE,
    endpointUrls: endpointUrls(feed, NO_CREDENTIALS),
    payloadEvidence: Object.fromEntries(
      Object.entries(bodies).map(([role, buffers]) => [
        role,
        buffers.map((body) => digestPayload(feed.endpoints[role]?.url ?? "https://x.test/", body)),
      ]),
    ),
  },
  payloads: plainPayloads(bodies) as Record<string, HeldPayload[]>,
});

/** The entry of one slot run through its built importer. */
export interface LedgerRun {
  /** Reuse already compiled reference tables when testing a cold reader. */
  withReader(reader: ImporterRunner): LedgerRun;
  feed: CatalogFeed;
  tables: Record<string, { decoder: string; table: Compiled }>;
  full(payloads?: Call["payloads"]): Promise<DecodeResult>;
  stream(document?: Body): Promise<DecodeResult>;
  status(index: Compiled, payloads?: Call["payloads"]): Promise<DecodeResult>;
}

/** Reads one reference document with the decoder a slot declares. */
export async function readTable(
  runner: ImporterRunner,
  feed: CatalogFeed,
  at: string,
  role: string,
  { decoder, document }: { decoder: string; document: Body },
): Promise<Compiled> {
  const { reference } = await decode(runner, {
    feed,
    mode: "reference",
    facts: { fetchedAt: at },
    table: { role, decoder },
    document: { body: bodyOf(document), gzip: false, url: "https://example.test/table" },
  });
  if (reference === undefined) throw new Error(`${decoder} gave no table`);
  return reference;
}

export async function ledgerRun(
  runner: ImporterRunner,
  key: string,
  entry: SlotEntry & { full: Call },
  feeds = FEEDS,
): Promise<LedgerRun> {
  const { at, tables: documents = {} } = entry.full;
  const { snapshot, ...rest } = feedOf(key, entry.full.feed, feeds);
  const feed: CatalogFeed = snapshot && !entry.full.excerpt ? { ...rest, snapshot } : rest;
  const tables: LedgerRun["tables"] = {};
  for (const [role, table] of Object.entries(documents)) {
    const { decoder } = table;
    tables[role] = { decoder, table: await readTable(runner, feed, at, role, table) };
  }
  const slot = slotOf(feed);
  const cells = slotFacts(slot).footprint === "cell";
  const forReader = (reader: ImporterRunner): LedgerRun => {
    const run = (request: Omit<DecodeRequest, "reference">) =>
      decode(reader, { ...request, reference: tables });
    const stream = (document = entry.full.payloads["main"] as Body) => {
      const { payloads: _, ...request } = requestOf(feed, at, {});
      const body = bodyOf(document);
      return run({ ...request, mode: "stream", document: { body, gzip: false, url: "x" } });
    };
    return {
      withReader: forReader,
      feed,
      tables,
      stream,
      // A slot that is only ever streamed has no other way to read a whole answer.
      full: (payloads = entry.full.payloads) =>
        cells || slot.modes.includes("full")
          ? run({ ...requestOf(feed, at, bodiesOf(payloads)), mode: cells ? "cell" : "full" })
          : [payloads["main"]].flat().length === 1
            ? stream([payloads["main"]].flat()[0] as Body)
            : Promise.reject(new Error("a streamed role is one document")),
      status: (statusIndex, payloads = entry.status?.payloads ?? {}) =>
        decode(reader, {
          ...requestOf(feed, at, bodiesOf(payloads)),
          mode: "status",
          statusIndex,
        }),
    };
  };
  return forReader(runner);
}

/** Runs a planned entry: every request its reader asks for, answered, and the decode of the answers. */
export async function plannedRun(
  runner: ImporterRunner,
  key: string,
  call: PlannedCall,
  feeds = FEEDS,
): Promise<{ asked: Record<string, number>; result: DecodeResult }> {
  const slot = feeds.slots.get(key);
  const feed = feedOf(key, call.feed, feeds);
  const facts = {
    fetchedAt: call.at,
    cadenceSec: feed.cadenceSec,
    ...(call.retained ? { retained: [...call.retained] } : {}),
  };
  const asked: Record<string, number> = {};
  const acquired = await acquire(runner, {
    feed,
    facts,
    port: {
      async perform({ operation, arguments: args }) {
        asked[operation] = (asked[operation] ?? 0) + 1;
        const answer = call.answer(operation, args);
        return typeof answer === "number"
          ? { status: answer, fetchedAt: call.at }
          : { status: 200, body: bodyOf(answer), fetchedAt: call.at };
      },
    },
  });
  const window = slot?.messageWindow;
  // A bulletin's messages are payloads of their role; any other plan's answers are read as they came.
  const result = await decode(runner, {
    feed,
    mode: "full",
    facts,
    ...(window
      ? {
          payloads: plainPayloads({
            [window.role]: acquired.answers.flatMap(({ request, body }) =>
              request.operation === window.operation && body ? [body] : [],
            ),
          }),
        }
      : { acquired }),
  });
  return { asked, result };
}

/** The records a decode gave, by class, none left out. */
export function given(output: DecodedRecords): Gives {
  const counts = {
    situations: output.situations.length,
    features: output.features.length,
    observations: output.observations.length,
    offers: output.offers.length,
  };
  return Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0));
}
