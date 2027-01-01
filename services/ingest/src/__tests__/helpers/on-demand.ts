import type { CatalogFeed, FeedDefinition, LookupFn } from "@openconditions/ingest-framework";
import { buildRegistry, type Registry } from "@openconditions/model";
import { productionModules } from "@openconditions/model-registry";
import type { ReadThroughDeps } from "../../on-demand/read-through.js";
import { permittedFeed } from "./catalog.js";
import { withFuelDomain } from "./fuel-domain.js";
import { fuelStations } from "./fuel-stations.js";
import { defineStubDomain, type StubFormat, stubImporters } from "./stub-importers.js";

/**
 * A test-only on-demand source: an upstream answering one fuel station per
 * grid cell asked for, at the cell's centre, with an e5 price and a tariff.
 * Test-only: no runtime module imports this helper.
 */

const FORMAT = "cell-stations";
/** The same stations, read as one whole list by a scheduled poll. */
export const LIST_FORMAT = "listed-stations";

const stations = (format: string) =>
  ({
    kind: "features",
    products: ["fuel"],
    produces: { kinds: ["fuel_station", "energy_tariff"], properties: ["fuel.price"] },
    roles: { main: { required: true } },
    parse: (feed, payloads, ctx) =>
      fuelStations(feed, payloads, {
        format,
        fetchedAt: ctx.fetchedAt,
        productsComplete: false,
        isCapped: (station) => station.capped === true,
      }),
  }) satisfies StubFormat;

/** An operator search with explicit consent to contact just these sources. */
export const interactive = (...feeds: Pick<CatalogFeed, "id">[]) => ({
  scope: "operator" as const,
  acquisition: "interactive" as const,
  acquireSource: feeds.map((feed) => feed.id),
});

export const START = new Date("2026-10-03T10:00:00.000Z");

export const testDomain = defineStubDomain({
  id: "fuel",
  products: ["fuel"],
  formats: {
    [FORMAT]: { ...stations(FORMAT), cell: true },
    [LIST_FORMAT]: stations(LIST_FORMAT),
  },
});

export const registry: Registry = buildRegistry(productionModules);

/** The coverage of every test source. */
const COVERAGE: [number, number, number, number] = [8, 49, 9, 50];

/** An on-demand feed of its own (id, ledger, quota and URL), so no test depends on another's state. */
export function onDemandFeed(operator: string, over: Partial<FeedDefinition> = {}): CatalogFeed {
  const definition: FeedDefinition = {
    operator,
    product: "fuel",
    name: "Test cell stations",
    format: FORMAT,
    tier: "authoritative",
    endpoints: {
      main: {
        url: `https://example.test/${operator}?w={west}&s={south}&e={east}&n={north}`,
        cadenceSec: 900,
      },
    },
    freshnessWindowSec: 900,
    accessMode: "on_demand",
    onDemand: { cellDeg: 0.1, ttlSec: 900, maxCellsPerRead: 4, probe: [8.45, 49.05] },
    coverage: { bbox: COVERAGE },
    license: "CC0-1.0",
    terms: { url: "https://example.test/licence", reviewedAt: "2026-10-01" },
    attribution: "Test cell stations",
    privacyUrl: "https://example.test/privacy",
    ...over,
  };
  return permittedFeed(definition, {
    domain: "fuel",
    region: "de",
    file: "feeds/fuel/de.jsonc",
    maintainers: [],
  });
}

export const fakeLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

/** The station id the upstream answers for the cell whose south-west corner is given. */
export const stationOf = (west: number, south: number) => `s${west}_${south}`;

/**
 * A stub upstream: counts its calls, answers one station per cell, and can be
 * held (every call waits until released), made to fail or to answer nothing.
 */
export function upstream() {
  const calls: URL[] = [];
  let failing = false;
  let empty = false;
  let capped = false;
  let gate: Promise<void> | undefined;
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url);
    if (gate) await gate;
    if (failing) return new Response("upstream down", { status: 503 });
    if (empty) return new Response("[]", { headers: { "content-type": "application/json" } });
    const [w, s, e, n] = ["w", "s", "e", "n"].map((k) => Number(url.searchParams.get(k)));
    const station = {
      id: stationOf(w!, s!),
      lon: (w! + e!) / 2,
      lat: (s! + n!) / 2,
      e5: "1.799",
      ...(capped ? { capped } : {}),
    };
    return new Response(JSON.stringify([station]), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return {
    fetch,
    calls,
    /** Holds every call until the returned release is called. */
    hold(): () => void {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        gate = undefined;
        release();
      };
    },
    fail(on: boolean) {
      failing = on;
    },
    /** Answers no station for any cell. */
    answerEmpty(on: boolean) {
      empty = on;
    },
    /** Answers every cell as cut at a result cap. */
    answerCapped(on: boolean) {
      capped = on;
    },
  };
}

export async function mockOnDemandDomain(importOriginal: <T>() => Promise<T>) {
  const original = await importOriginal<typeof import("../../domains.js")>();
  return withFuelDomain(original, () => testDomain);
}

/** The readers of {@link testDomain} in place of the process's runner. */
export const mockOnDemandImporters = async () => ({ importers: () => stubImporters(testDomain) });

export function readThroughDeps(
  fetch: typeof globalThis.fetch,
  deadlineMs: number,
  options: Pick<Partial<ReadThroughDeps>, "now" | "credentialSource" | "unprovided"> = {},
): Omit<ReadThroughDeps, "authority" | "demand"> {
  return {
    fetch,
    deadlineMs,
    now: () => START,
    registry,
    instanceId: "test.local",
    lookup: fakeLookup,
    ...options,
  };
}
