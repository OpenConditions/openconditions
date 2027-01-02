import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  type CredentialValues,
  guardedFetch,
  guardOptionsFromEnv,
  type LookupFn,
  loadCatalog,
  readCatalogDir,
} from "@openconditions/ingest-framework";
import { roadsDomain } from "@openconditions/roads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INGEST_DOMAINS } from "../domains.js";
import {
  type RunRestrictionSmokeOptions,
  runRestrictionSmoke as runWithGuarded,
} from "../ops/smoke-road-restrictions.js";
import {
  EMPTY,
  ndwRestrictionsXml,
  ROADWORKS,
  roadworks,
} from "./helpers/road-restriction-fixtures.js";

/**
 * The smoke command, offline. Fixture responses and a fake DNS lookup keep this
 * suite hermetic: it never contacts a network and never needs Docker. The real
 * database path is proved by the restriction integration suites.
 */

const CHECKED_AT = "2026-09-12T07:14:00.000Z";

const fakeLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

/** The run over the guard its admitted work puts on a transport. */
const runRestrictionSmoke = (
  options: RunRestrictionSmokeOptions,
  deps: {
    fetch?: typeof fetch;
    lookup: LookupFn;
    now?: () => string;
    catalog?: Parameters<typeof runWithGuarded>[1]["catalog"];
    credentials?: CredentialValues;
  },
) =>
  runWithGuarded(options, {
    fetch: guardedFetch(
      deps.fetch ?? (() => Promise.reject(new Error("no transport"))),
      guardOptionsFromEnv(),
      {},
      deps.lookup,
    ),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.catalog ? { catalog: deps.catalog } : {}),
    ...(deps.credentials ? { credentials: deps.credentials } : {}),
  });

function serve(payload: unknown, opts: { failWeights?: boolean } = {}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(typeof input === "object" && "url" in input ? input.url : input);
    if (opts.failWeights && url.includes("weight-restrictions")) {
      return new Response("upstream down", { status: 503 });
    }
    const body = url.startsWith(ROADWORKS) ? payload : EMPTY;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        "content-type": "application/json",
        etag: 'W/"smoke"',
        "last-modified": "Fri, 12 Sep 2026 07:00:00 GMT",
      },
    });
  }) as unknown as typeof fetch;
}

let outputDir: string;

async function credentialFixture(kind: "bearer" | "query-key", value: string) {
  const catalogue = readCatalogDir(
    fileURLToPath(new URL("../../../../feeds", import.meta.url)),
    [roadsDomain],
    { otherDomains: "ignore" },
  );
  const original = catalogue.files
    .find((file) => file.region === "fi")!
    .feeds.find((feed) => feed.operator === "digitraffic" && feed.product === "events")!;
  const feed = structuredClone(original);
  feed.credentials = { api_key: { title: "Owned test key" } };
  feed.auth =
    kind === "bearer"
      ? { kind, credential: "api_key" }
      : { kind, param: "api_key", credential: "api_key" };
  const feeds = fileURLToPath(new URL("../../../../feeds", import.meta.url));
  const local = [{ domain: "roads", region: "fi", definition: feed }];
  return {
    catalog: loadCatalog(INGEST_DOMAINS, feeds, { local }),
    credentials: { "fi-digitraffic-events.api_key": value },
  };
}

beforeEach(async () => {
  outputDir = await mkdtemp(join(tmpdir(), "oc-smoke-"));
});

afterEach(async () => {
  await rm(outputDir, { recursive: true, force: true });
});

describe("runRestrictionSmoke", () => {
  it("redacts a declared credential from real header-validation failures", async () => {
    const secret = "smoke-owned-header-value\nsecond-sensitive-part";
    const fixture = await credentialFixture("bearer", secret);
    let transportCalls = 0;
    const error = await runRestrictionSmoke(
      { sourceId: "fi-digitraffic-events", outputDir },
      {
        ...fixture,
        fetch: async () => {
          transportCalls++;
          throw new Error("unexpected transport");
        },
        lookup: fakeLookup,
        now: () => CHECKED_AT,
      },
    ).catch((failure: unknown) => failure);
    expect(transportCalls).toBe(0);
    expect(error).toBeInstanceOf(Error);
    const failure = error as Error;
    expect(failure.message).toContain("invalid header value");
    expect(failure.message).not.toContain(secret);
    expect(failure.message).toContain("***");
    expect(failure.stack).not.toContain(secret);
    expect(failure.cause).toBeUndefined();
  });

  it("keeps query credentials on requests but out of the shared smoke report", async () => {
    const secret = "smoke-owned-query-value";
    const fixture = await credentialFixture("query-key", secret);
    const outgoing: string[] = [];
    const inner = serve(roadworks());
    const report = await runRestrictionSmoke(
      { sourceId: "fi-digitraffic-events", outputDir },
      {
        ...fixture,
        fetch: async (input, init) => {
          outgoing.push(String(input));
          return inner(input, init);
        },
        lookup: fakeLookup,
        now: () => CHECKED_AT,
      },
    );
    expect(report.snapshot.accepted).toBe(5);
    expect(outgoing).toHaveLength(4);
    expect(outgoing.every((url) => new URL(url).searchParams.get("api_key") === secret)).toBe(true);
    expect(report.requests).toHaveLength(4);
    expect(
      report.requests.every(
        (request) => new URL(request.url).searchParams.get("api_key") === "***",
      ),
    ).toBe(true);
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(await readFile(join(outputDir, "report.json"), "utf8")).not.toContain(secret);
  });

  it("still rejects an unprintable acquisition failure with a safe diagnostic", async () => {
    const fixture = await credentialFixture("bearer", "smoke-owned-bearer-value");
    let transportCalls = 0;
    const error = await runRestrictionSmoke(
      { sourceId: "fi-digitraffic-events", outputDir },
      {
        ...fixture,
        fetch: async () => {
          transportCalls++;
          throw Object.create(null);
        },
        lookup: fakeLookup,
        now: () => CHECKED_AT,
      },
    ).catch((failure: unknown) => failure);
    expect(transportCalls).toBeGreaterThan(0);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("smoke acquisition failed");
  });

  it("accounts for a four-partition run and reports the verified restrictions", async () => {
    const report = await runRestrictionSmoke(
      { sourceId: "fi-digitraffic-events", outputDir },
      { fetch: serve(roadworks()), lookup: fakeLookup, now: () => CHECKED_AT },
    );
    expect(report.mode).toBe("validation-only");
    expect(report.checkedAt).toBe(CHECKED_AT);
    expect(report.feedUrls).toHaveLength(4);
    expect(report.requests).toHaveLength(4);
    expect(report.requests.every((request) => request.status === 200)).toBe(true);
    expect(report.requests.some((request) => request.etag === 'W/"smoke"')).toBe(true);
    expect(report.snapshot).toMatchObject({
      inputCount: 5,
      uniqueCount: 5,
      accepted: 5,
      terminal: 0,
      unlocatable: 0,
    });
    expect(report.restrictions.situations).toBe(5);
    expect(report.restrictions.effects).toBeGreaterThanOrEqual(8);
    expect(report.restrictions.kinds["gross_weight:kg"]).toBeGreaterThanOrEqual(3);
    expect(report.restrictions.unsupported).toBe(0);
    expect(report.provenance).toMatchObject({
      license: "CC-BY-4.0",
      licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      // The reviewed terms page the grant rests on.
      termsUrl: "https://www.digitraffic.fi/en/terms-of-service/",
      publisher: "Fintraffic / Digitraffic",
    });
    expect(report.notes.some((note) => note.includes("validation-only"))).toBe(true);
  });

  it("writes a report and a display artifact without the raw national payload", async () => {
    await runRestrictionSmoke(
      { sourceId: "fi-digitraffic-events", outputDir },
      { fetch: serve(roadworks()), lookup: fakeLookup, now: () => CHECKED_AT },
    );
    const report = JSON.parse(await readFile(join(outputDir, "report.json"), "utf8"));
    expect(report.sourceId).toBe("fi-digitraffic-events");
    const display = await readFile(join(outputDir, "display.geojson"), "utf8");
    expect(display).not.toContain("sourceRaw");
    expect(display).not.toContain("Fintraffic Tieliikennekeskus");
    expect(display).toContain("dimension_limit");
  });

  it("reports a restriction kind the snapshot does not contain as not observed", async () => {
    const withoutWeights = roadworks();
    withoutWeights.features = withoutWeights.features.filter(
      (feature) =>
        (feature["properties"] as Record<string, unknown>)["situationId"] === "GUID50468844",
    );
    const report = await runRestrictionSmoke(
      { sourceId: "fi-digitraffic-events", outputDir },
      { fetch: serve(withoutWeights), lookup: fakeLookup, now: () => CHECKED_AT },
    );
    expect(report.restrictions.kinds["height:m"]).toBe(1);
    expect(report.restrictions.kinds["gross_weight:kg"]).toBeUndefined();
    expect(report.notes).toContain("not observed in this snapshot: gross_weight:kg");
  });

  it("fails a partial acquisition rather than reporting a small feed", async () => {
    await expect(
      runRestrictionSmoke(
        { sourceId: "fi-digitraffic-events", outputDir },
        {
          fetch: serve(roadworks(), { failWeights: true }),
          lookup: fakeLookup,
          now: () => CHECKED_AT,
        },
      ),
      // A failed partition surfaces as the transport error itself; either way
      // the run fails rather than reporting a smaller feed.
    ).rejects.toThrow(/503|acquisition/);
  });

  it("fails a malformed envelope rather than publishing a partial parse", async () => {
    const broken = (async (input: string | URL | Request) => {
      const url = String(typeof input === "object" && "url" in input ? input.url : input);
      return new Response(url.startsWith(ROADWORKS) ? "{not json" : JSON.stringify(EMPTY), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    await expect(
      runRestrictionSmoke(
        { sourceId: "fi-digitraffic-events", outputDir },
        { fetch: broken, lookup: fakeLookup, now: () => CHECKED_AT },
      ),
    ).rejects.toThrow();
  });

  it("fails a record with no stable identity", async () => {
    const malformed = roadworks();
    malformed.features = malformed.features.map((feature, index) =>
      index === 0
        ? { ...feature, properties: { ...(feature["properties"] as object), situationId: null } }
        : feature,
    );
    await expect(
      runRestrictionSmoke(
        { sourceId: "fi-digitraffic-events", outputDir },
        { fetch: serve(malformed), lookup: fakeLookup, now: () => CHECKED_AT },
      ),
    ).rejects.toThrow(/1 of \d+ records cannot be read/);
  });

  it("rejects an unsupported source and a missing output directory", async () => {
    await expect(
      // Cast deliberately: the runtime guard must hold even when a caller
      // bypasses the compile-time source union.
      runRestrictionSmoke(
        { sourceId: "de-autobahn-events" as never, outputDir },
        { lookup: fakeLookup },
      ),
    ).rejects.toThrow(/unsupported restriction smoke source/);
    await expect(
      runRestrictionSmoke(
        { sourceId: "fi-digitraffic-events", outputDir: "  " },
        { fetch: serve(roadworks()), lookup: fakeLookup },
      ),
    ).rejects.toThrow(/output directory/);
  });

  it("accepts a valid complete empty snapshot as an honest empty observation", async () => {
    const report = await runRestrictionSmoke(
      { sourceId: "fi-digitraffic-events", outputDir },
      { fetch: serve(EMPTY), lookup: fakeLookup, now: () => CHECKED_AT },
    );
    expect(report.snapshot).toMatchObject({ inputCount: 0, accepted: 0 });
    expect(report.restrictions.situations).toBe(0);
    expect(report.notes.some((note) => note.includes("frozen fixtures remain the gate"))).toBe(
      true,
    );
  });
});

/**
 * The same command against the shipped NDW descriptor, still offline: the
 * reviewed reduced capture is served gzip-compressed exactly as the real
 * endpoint serves it.
 */
describe("runRestrictionSmoke — nl-ndw-events", () => {
  const ndwXml = ndwRestrictionsXml();

  function serveXml(body: string, status = 200): typeof fetch {
    return (async () =>
      new Response(status === 200 ? new Uint8Array(gzipSync(Buffer.from(body, "utf8"))) : null, {
        status,
        headers: {
          "content-type": "application/xml",
          etag: 'W/"ndw-smoke"',
          "last-modified": "Sat, 12 Sep 2026 07:13:00 GMT",
        },
      })) as unknown as typeof fetch;
  }

  it("accounts for every record and reports the verified conditions", async () => {
    const report = await runRestrictionSmoke(
      { sourceId: "nl-ndw-events", outputDir },
      { fetch: serveXml(ndwXml), lookup: fakeLookup, now: () => CHECKED_AT },
    );
    expect(report.sourceId).toBe("nl-ndw-events");
    expect(report.sourceFormat).toBe("datex2");
    expect(report.snapshot).toMatchObject({
      inputCount: 6,
      uniqueCount: 6,
      accepted: 6,
      terminal: 0,
      unlocatable: 0,
      duplicates: 0,
    });
    // The two lorry closures each state a delay band, read as a delay of the
    // lorries they apply to: vehicle-specific effects beside the closures.
    expect(report.restrictions.effects).toBe(6);
    expect(report.restrictions.kinds["height:m"]).toBe(1);
    expect(report.restrictions.kinds["vehicle_class:truck"]).toBe(4);
    expect(report.restrictions.kinds["vehicle_usage:emergency_services"]).toBe(1);
    expect(report.restrictions.applicability["classes"]).toBe(6);
    expect(report.restrictions.unsupported).toBe(0);
    // Weight, width and length have no verified live coverage for this source.
    for (const kind of ["gross_weight:kg", "width:m", "length:m"]) {
      expect(report.restrictions.kinds[kind]).toBeUndefined();
      expect(report.notes).toContain(`not observed in this snapshot: ${kind}`);
    }
  });

  it("reports the source rights, version and freshness the descriptor declares", async () => {
    await runRestrictionSmoke(
      { sourceId: "nl-ndw-events", outputDir },
      { fetch: serveXml(ndwXml), lookup: fakeLookup, now: () => CHECKED_AT },
    );
    const report = JSON.parse(await readFile(join(outputDir, "report.json"), "utf8"));
    expect(report.freshnessWindowSec).toBe(300);
    expect(report.feedUrls).toEqual(["https://opendata.ndw.nu/actueel_beeld.xml.gz"]);
    expect(report.provenance).toMatchObject({
      license: "CC0-1.0",
      licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
      // The reviewed terms page the grant rests on.
      termsUrl: "https://www.ndw.nu/service/copyright",
      publisher: "NDW / Rijkswaterstaat",
      rightsReviewedAt: "2026-09-12",
    });
    expect(report.provenance.recordVersion).not.toBeNull();
    expect(report.provenance.sourceUpdatedAt).not.toBeNull();
    const display = await readFile(join(outputDir, "display.geojson"), "utf8");
    expect(display).toContain("emergency_services");
    expect(display).not.toContain("sourceRaw");
    // The reduced capture carries no contact fields; assert none appear anyway.
    expect(display).not.toContain("telephone");
    expect(display).not.toContain("contactDetails");
  });

  it("reports a valid empty publication as empty rather than as a failure", async () => {
    const report = await runRestrictionSmoke(
      { sourceId: "nl-ndw-events", outputDir },
      {
        fetch: serveXml(ndwXml.replace(/<sit:situation\b[\s\S]*<\/sit:situation>/, "")),
        lookup: fakeLookup,
        now: () => CHECKED_AT,
      },
    );
    expect(report.snapshot).toMatchObject({ inputCount: 0, accepted: 0 });
    expect(report.restrictions.situations).toBe(0);
    expect(report.notes.some((note) => note.includes("frozen fixtures remain the gate"))).toBe(
      true,
    );
  });

  it.each([
    ["truncated gzip", "gzip"],
    ["truncated XML", "xml"],
  ])("fails %s rather than reporting an empty source", async (_label, kind) => {
    const fetchImpl =
      kind === "gzip"
        ? ((async () =>
            new Response(new Uint8Array(gzipSync(Buffer.from(ndwXml, "utf8"))).slice(0, 200), {
              status: 200,
              headers: { "content-type": "application/xml" },
            })) as unknown as typeof fetch)
        : serveXml("<mc:messageContainer>");
    await expect(
      runRestrictionSmoke(
        { sourceId: "nl-ndw-events", outputDir },
        { fetch: fetchImpl, lookup: fakeLookup, now: () => CHECKED_AT },
      ),
    ).rejects.toThrow();
  });
});
