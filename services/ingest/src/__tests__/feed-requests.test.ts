import type { SlotDescriptor } from "@openconditions/importer-contract";
import { type CatalogFeed, endpointSchema } from "@openconditions/ingest-framework";
import { afterEach, describe, expect, it } from "vitest";
import {
  executionDigest,
  pollKey,
  readAs,
  readerOf,
  requestDigest,
} from "../acquisition/execution.js";
import { nextApproval } from "../acquisition/plan.js";
import { ENDPOINT_ASKS_NOTHING_BY, requestsOf } from "../acquisition/requests.js";
import {
  descriptionDigest,
  fingerprintOf,
  reviewChanges,
  reviewDescription,
  reviewOf,
} from "../acquisition/review.js";
import { Operations } from "../importers/operations.js";
import { SLOTS } from "../importers/registry.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { reviewLines } from "../ops/instance-text.js";
import { REPO_CATALOG, repoFeed as sharedFeed } from "./helpers/catalog.js";

type Mutable = Record<string, unknown>;

/** A feed of its own each time, as another start of the service loads it. */
const repoFeed = (id: string): CatalogFeed => structuredClone(sharedFeed(id));

/** What binds a feed's work to its requests: the review, the identity of its requests, its reading. */
const bindings = (feed: CatalogFeed) => ({
  review: descriptionDigest(reviewDescription(feed, REPO_CATALOG)),
  requests: requestDigest(feed),
  execution: executionDigest(feed),
});

describe("publisher intervals and reusable answers", () => {
  it("applies a lower dispatch limit without changing what was read", () => {
    const feed = repoFeed("ca-bc-drivebc-cameras");
    const slower = withSettings(feed, { ...DEFAULT_SETTINGS, options: { perMinute: 1 } });
    expect(executionDigest(slower)).not.toBe(executionDigest(feed));
    expect(pollKey(slower, "main")).toBe(pollKey(feed, "main"));
    expect(requestDigest(slower)).toBe(requestDigest(feed));
    expect(readerOf(slower, "reader")).toBe(readerOf(feed, "reader"));
  });

  it.each(["fr-irve-charging", "de-dwd-cdc-weather"])(
    "keeps %s work across a name or review date edit but separates accounts and binding terms",
    (id) => {
      const feed = repoFeed(id);
      const role = Object.keys(feed.endpoints)[0]!;
      for (const edit of [
        { name: "Corrected name" },
        { terms: { ...feed.terms, reviewedAt: "2027-01-01" } },
      ]) {
        const revised = { ...feed, ...edit };
        expect(bindings(revised)).toEqual(bindings(feed));
        expect(pollKey(revised, role)).toBe(pollKey(feed, role));
      }
      const other = readAs(feed, { publisher: 2 });
      expect(pollKey(other, role)).not.toBe(pollKey(feed, role));
      expect(requestDigest(other)).not.toBe(requestDigest(feed));
      const terms = { ...feed.terms, revision: "new scope" };
      expect(bindings({ ...feed, terms }).execution).not.toBe(bindings(feed).execution);
    },
  );

  it("starts a separate interval for a changed endpoint only", () => {
    const feed = repoFeed("fr-irve-charging");
    const status = { ...feed.endpoints["status"]!, url: "https://example.org/status" };
    const moved = { ...feed, endpoints: { ...feed.endpoints, status } };
    expect(pollKey(moved, "status")).not.toBe(pollKey(feed, "status"));
    for (const role of ["main", "tariffs"]) expect(pollKey(moved, role)).toBe(pollKey(feed, role));
  });
});

const restores: (() => void)[] = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

/** Changes a slot of the service for one test, as another image of it would have it. */
function redescribe(key: string, over: Partial<SlotDescriptor>): void {
  const slot = SLOTS.get(key) as unknown as Mutable;
  const before = { ...slot };
  Object.assign(slot, over);
  restores.push(() => {
    for (const name of Object.keys(over)) delete slot[name];
    Object.assign(slot, before);
  });
}

/** Every value within an object, with its path. */
function* leaves(
  value: unknown,
  path: string[] = [],
): Generator<{ path: string[]; value: unknown }> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) yield { path, value };
  else for (const [key, member] of Object.entries(value)) yield* leaves(member, [...path, key]);
}

const changed = (value: unknown): unknown =>
  typeof value === "number"
    ? value + 1
    : typeof value === "boolean"
      ? undefined
      : Array.isArray(value)
        ? value.slice(1)
        : value === "string" || value === "integer" || value === "instant"
          ? value
          : `${String(value)}x`;

/** A copy of `value` with the one at `path` replaced. */
function withAt(value: unknown, [step, ...rest]: readonly string[], put: unknown): unknown {
  if (step === undefined) return put;
  const held = value as Mutable;
  return { ...held, [step]: withAt(held[step], rest, put) };
}

describe("what a plan may ask for", () => {
  const IT_PUN = REPO_CATALOG.feeds.find(({ format }) => format === "pun")!.id;
  const PLANNED = ["nz-geonet-quakes", "jp-jma-quakes", "ar-smn-alerts", IT_PUN];

  it("is asked about again when a request takes another filter", () => {
    const feed = () => repoFeed("nz-geonet-quakes");
    const before = reviewDescription(feed(), REPO_CATALOG);
    const was = bindings(feed());
    const review = (digest: string) => fingerprintOf("a.example.org", "nz-geonet-quakes", digest);
    const fingerprint = review(was.review);
    const slot = SLOTS.get("hazards/geonet")!;
    const recent = { ...slot.operations!["recent"]!, query: { MMI: "5" } };
    redescribe("hazards/geonet", { operations: { ...slot.operations, recent } });
    const now = bindings(feed());
    expect(now.review).not.toBe(was.review);
    expect(now.requests).not.toBe(was.requests);
    expect(now.execution).not.toBe(was.execution);
    expect(reviewChanges(before, reviewDescription(feed(), REPO_CATALOG))).toEqual([
      { field: "plan.operations.recent.query.MMI", now: "5" },
    ]);
    // The review that stood ends with its epoch, and nothing is asked before the next one.
    const standing = { epoch: 3, review: fingerprint };
    const offered = { fingerprint: review(now.review), review: reviewOf(3, fingerprint) };
    expect(nextApproval(standing, offered)).toEqual({ epoch: 4, review: null });
  });

  it.each(PLANNED)("is part of the review and the identity of %s to its last detail", (id) => {
    const key = `${repoFeed(id).domain}/${repoFeed(id).format}`;
    const { operations, acquisition } = SLOTS.get(key)!;
    const was = bindings(repoFeed(id));
    let tried = 0;
    for (const { path, value } of leaves({ operations, acquisition })) {
      const put = changed(value);
      // A type is an enumeration of its own, and the switch that turns the plan on no request.
      if (put === value || path.at(-1) === "byEndpoint") continue;
      // Another role has no endpoint to ask, and another argument nothing that fills it.
      if (["role", "start", "end", "operation"].includes(path.at(-1)!)) continue;
      redescribe(key, withAt({ operations, acquisition }, path, put) as Partial<SlotDescriptor>);
      const now = bindings(repoFeed(id));
      const where = path.join(".");
      expect(now.review, where).not.toBe(was.review);
      expect(now.requests, where).not.toBe(was.requests);
      restores.pop()!();
      tried++;
    }
    expect(tried).toBeGreaterThan(10);
    expect(bindings(repoFeed(id))).toEqual(was);
  });

  it("is what is sent: a request is built from the description alone", () => {
    const { plan } = requestsOf(repoFeed("nz-geonet-quakes"));
    const operations = new Operations(
      { ...plan!, operations: { recent: { ...plan!.operations["recent"]!, query: { MMI: "4" } } } },
      { at: "2026-12-31T08:00:00Z" },
    );
    const [request] = operations.admit([{ operation: "recent", arguments: {} }]);
    expect(request?.url).toBe("https://api.geonet.org.nz/quake?MMI=4");
    expect(() => operations.admit([{ operation: "window", arguments: {} }])).toThrow(
      /does not declare/,
    );
  });

  it("is refused where an endpoint states more than a plan's request carries", () => {
    const feed = repoFeed("nz-geonet-quakes");
    const asking = (over: object): CatalogFeed => ({
      ...feed,
      endpoints: { ...feed.endpoints, recent: { ...feed.endpoints["recent"]!, ...over } },
    });
    expect(() => requestsOf(asking({ headers: { "X-Key": "a" } }))).toThrow(/without its headers/);
    expect(() => requestsOf(asking({ method: "POST" }))).toThrow(/without its method/);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a catalogue placeholder
    const keyed = "https://api.geonet.org.nz/quake?key=${key}";
    expect(() => requestsOf(asking({ url: keyed }))).toThrow(/nothing fills \$\{key\}/);
    expect(() => requestsOf(asking({ url: "https://api.geonet.org.nz/{item}" }))).toThrow(
      /nothing fills \{item\}/,
    );
  });

  it("is read by its operator, each request with its arguments and what all may take", () => {
    const text = reviewLines(reviewDescription(repoFeed("jp-jma-quakes"), REPO_CATALOG)).join("\n");
    expect(text).toContain(
      "report       GET https://www.data.jma.go.jp/developer/xml/data/{message}.xml (planned)",
    );
    expect(text).toMatch(/arguments \{"message":\{"type":"string","pattern":/);
    expect(text).toMatch(/"requests":4008/);
  });
});

describe("what an endpoint asks for", () => {
  /** A value of each field an endpoint can have, other than the one the feed under test states. */
  const VALUES: Record<keyof typeof endpointSchema.shape, unknown> = {
    url: "https://example.org/other",
    urls: ["https://example.org/a", "https://example.org/b"],
    reference: { kind: "mobilithek", offerId: "1", fileNamePrefix: "a" },
    expand: "key",
    fanout: "tolerant",
    method: "POST",
    body: "{}",
    headers: { "X-Area": "north" },
    geofa: { pageSize: 2000 },
    pagination: { skipParam: "offset", pageSize: 100 },
    follow: { path: "url" },
    each: { role: "main", records: "items", field: "id" },
    plan: "daily",
    unzip: {},
    impersonate: true,
    gzip: true,
    decoder: "table",
    cadenceSec: 1,
    terms: { note: "its own" },
    maxPayloadAgeSec: 60,
    budget: { maxBytes: 1, deadlineSec: 1 },
    maxResponseBytes: 1,
    timeoutSec: 1,
    changesSince: { param: "since" },
  };

  it.each(Object.entries(VALUES))(
    "is asked about again after a change of %s, or says why not",
    (field, value) => {
      expect(Object.keys(VALUES).sort()).toEqual(Object.keys(endpointSchema.shape).sort());
      const feed = repoFeed("fr-irve-charging");
      const [role] = Object.keys(feed.endpoints) as [string];
      const other: CatalogFeed = {
        ...feed,
        endpoints: {
          ...feed.endpoints,
          [role]: { ...feed.endpoints[role]!, [field]: value } as never,
        },
      };
      const excluded = Object.hasOwn(ENDPOINT_ASKS_NOTHING_BY, field);
      const [was, now] = [bindings(feed), bindings(other)];
      if (excluded) expect(now.review).toBe(was.review);
      else expect(now.review).not.toBe(was.review);
      // The identity leaves out the timing alone.
      if (field === "cadenceSec") expect(now.requests).toBe(was.requests);
      else expect(now.requests).not.toBe(was.requests);
    },
  );

  it("says how many pages and items it may come to", () => {
    const paged = (pagination: object) => {
      const feed = repoFeed("fr-irve-charging");
      const main = { ...feed.endpoints["main"]!, pagination } as never;
      return requestsOf({ ...feed, endpoints: { ...feed.endpoints, main } }).endpoints["main"]!;
    };
    expect(paged({ skipParam: "offset", pageSize: 100, totalPath: "total" })["pages"]).toEqual({
      skipParam: "offset",
      pageSize: 100,
      maxPages: 100,
    });
    expect(paged({ mode: "link", maxPages: 7 })["pages"]).toEqual({ mode: "link", maxPages: 7 });
  });
});

it("says what else a format adds to how its feeds are asked", () => {
  const was = bindings(repoFeed("fr-irve-charging"));
  for (const over of [
    { pacing: "cache-lifetime" },
    { shownWhile: "http-fresh" },
    { delivery: "generation" },
    { alsoRequests: ["https://example.org/more"] },
  ] as const) {
    redescribe("charging/irve", over);
    const now = bindings(repoFeed("fr-irve-charging"));
    expect(now.review, JSON.stringify(over)).not.toBe(was.review);
    expect(now.requests, JSON.stringify(over)).not.toBe(was.requests);
    restores.pop()!();
  }
});
