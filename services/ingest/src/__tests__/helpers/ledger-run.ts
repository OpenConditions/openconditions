import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { slotFacts } from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  type DecodedRecords,
  digestPayload,
  type FeedDefinition,
  type HeldPayload,
  toCatalogFeed,
} from "@openconditions/ingest-framework";
import {
  type Compiled,
  type DecodeRequest,
  type DecodeResult,
  decode,
} from "../../importers/decode.js";
import { SLOTS } from "../../importers/registry.js";
import type { ImporterRunner } from "../../importers/runner.js";
import { endpointUrls, plainPayloads } from "../../pipeline/facts.js";
import type { Body, Call, Gives, SlotEntry } from "../ledger/entry.js";
import { REPO_CATALOG } from "./catalog.js";

const PACKAGES = join(import.meta.dirname, "../../../../../packages");

export function bodyOf(body: Body): Buffer {
  if (Buffer.isBuffer(body)) return body;
  const [pkg, ...rest] = body.split("/") as [string, ...string[]];
  const path = join(PACKAGES, pkg, "src/__tests__/fixtures", ...rest);
  if (!existsSync(path)) throw new Error(`no fixture ${body}`);
  return readFileSync(path);
}

const FEEDS = new Map(
  [...REPO_CATALOG.feeds, ...REPO_CATALOG.disabled, ...REPO_CATALOG.discovered].map((feed) => [
    feed.id,
    feed,
  ]),
);

/** The feed a call names, or one of its own whose endpoints are the slot's roles. */
export function feedOf(key: string, feed: Call["feed"]): CatalogFeed {
  const [domain, format] = key.split("/") as [string, string];
  if (typeof feed === "string") {
    const known = FEEDS.get(feed);
    if (known === undefined) throw new Error(`the catalogue has no feed ${feed}`);
    return known;
  }
  const slot = SLOTS.get(key);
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
  return { ...toCatalogFeed(definition, { domain, region: "xx", file, maintainers: [] }), ...feed };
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
    endpointUrls: endpointUrls(feed),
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
): Promise<LedgerRun> {
  const { at, tables: documents = {} } = entry.full;
  const { snapshot, ...rest } = feedOf(key, entry.full.feed);
  const feed: CatalogFeed = snapshot && !entry.full.excerpt ? { ...rest, snapshot } : rest;
  const tables: LedgerRun["tables"] = {};
  for (const [role, table] of Object.entries(documents)) {
    const { decoder } = table;
    tables[role] = { decoder, table: await readTable(runner, feed, at, role, table) };
  }
  const cells = slotFacts(SLOTS.get(key)!).footprint === "cell";
  const run = (request: Omit<DecodeRequest, "reference">) =>
    decode(runner, { ...request, reference: tables });
  return {
    feed,
    tables,
    full: (payloads = entry.full.payloads) =>
      run({ ...requestOf(feed, at, bodiesOf(payloads)), mode: cells ? "cell" : "full" }),
    stream: (document = entry.full.payloads["main"] as Body) => {
      const { payloads: _, ...request } = requestOf(feed, at, {});
      const body = bodyOf(document);
      return run({ ...request, mode: "stream", document: { body, gzip: false, url: "x" } });
    },
    status: (statusIndex, payloads = entry.status?.payloads ?? {}) =>
      decode(runner, {
        ...requestOf(feed, at, bodiesOf(payloads)),
        mode: "status",
        statusIndex,
      }),
  };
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
