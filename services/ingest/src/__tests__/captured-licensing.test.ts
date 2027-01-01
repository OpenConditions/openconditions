import { siteDraft } from "@openconditions/charging";
import {
  admitsCatalogChild,
  type CatalogFeed,
  captureLicensing,
  createFetchState,
  effectiveRights,
  fetchEndpoint,
  isPublicLicense,
} from "@openconditions/ingest-framework";
import { Attribution, contentHash, Licensing, sealRecord } from "@openconditions/model";
import { describe, expect, it, vi } from "vitest";
import { attributionStamp, stampAttribution } from "../pipeline/publish.js";
import { repoFeed } from "./helpers/catalog.js";
import { registry, situationDraft } from "./helpers/situations.js";

const source = {
  id: "example",
  domain: "roads",
  format: "datex2",
  name: "Named dataset",
  license: "LicenseRef-TfL-Transport-Data-Service",
  attribution: "Required provider wording",
  homepage: "https://example.test/data",
  rights: {
    display: true,
    redistribution: true,
    derivedRedistribution: true,
    commercialUse: true,
    attributionRequired: true,
    retention: true,
  },
  terms: { notice: "© Distinct publisher", note: "Keep source date" },
  // No terms.url or review date: the grants are an unchecked claim.
  evidence: null,
  permissions: {
    display: "unknown",
    redistribute: "unknown",
    derive: "unknown",
    retain: "unknown",
    commercial: "unknown",
  },
} as CatalogFeed;

describe("acquisition captures licence definitions", () => {
  it("stamps immutable definitions and every upstream publisher while preserving policy identity", () => {
    const stamped = stampAttribution(
      {
        provenance: {
          sourceFormat: source.format,
          attribution: {},
          upstream: [{ publisher: "Borough", license: "CC-BY-4.0" }],
        },
      },
      source,
    );
    expect(stamped).toMatchObject({
      provenance: {
        attribution: {
          license: source.license,
          licensing: {
            version: 1,
            bindings: [
              {
                license: {
                  kind: "custom",
                  id: source.license,
                  name: "TfL Transport Data Service licence (OGL v2.0 with TfL amendments)",
                },
                notice: "© Distinct publisher",
              },
            ],
          },
        },
        upstream: [
          {
            licensing: {
              version: 1,
              bindings: [{ license: { kind: "spdx", expression: "CC-BY-4.0" } }],
            },
          },
        ],
      },
    });
    const { attribution } = stamped.provenance as {
      attribution: { licensing: { bindings: object[] } };
    };
    expect(attribution.licensing.bindings[0]).not.toHaveProperty("conditions");
  });
});

describe("upstream licensing within a poll", () => {
  const credit = { publisher: "Grid", license: "LicenseRef-KOGL-Type-1" };
  const upstreamOf = (stamp: ReturnType<typeof attributionStamp>, recordId: string) => {
    const draft = stamp({
      provenance: { sourceFormat: source.format, upstream: [{ ...credit, recordId }] },
    });
    return (draft.provenance as { upstream: [{ recordId: string; licensing: Licensing }] })
      .upstream[0];
  };

  it("validates a repeated credit once per poll while two polls interleave", () => {
    const a = attributionStamp(source);
    const b = attributionStamp(source);
    const parse = vi.spyOn(Licensing, "parse");
    try {
      const first = upstreamOf(a, "first");
      const other = upstreamOf(b, "other");
      const second = upstreamOf(a, "second");
      const last = upstreamOf(b, "last");
      // One feed and one upstream capture in each poll.
      expect(parse).toHaveBeenCalledTimes(4);
      expect(last.licensing).toBe(other.licensing);
      expect(first.licensing).not.toBe(other.licensing);
      expect(first.licensing).toBe(second.licensing);
      first.recordId = "changed";
      expect(second.recordId).toBe("second");
      const binding = first.licensing.bindings[0]!;
      expect(() => {
        binding.subject = "changed";
      }).toThrow(TypeError);
      expect(() => {
        binding.license.kind = "unknown";
      }).toThrow(TypeError);
      expect(first.licensing.declarations).toBeDefined();
      expect(binding.attribution?.evidenceUrls).toBeDefined();
      expect(() => first.licensing.declarations!.pop()).toThrow(TypeError);
      expect(() => binding.attribution!.evidenceUrls.pop()).toThrow(TypeError);
      expect(second.licensing).toEqual(other.licensing);
    } finally {
      parse.mockRestore();
    }
  });

  it("keeps acquired evidence apart from derived terms for the same publisher", () => {
    const stamp = attributionStamp(source);
    const licensing = captureLicensing({ ...source, name: "Original terms" });
    const captured = { ...credit, licensing };
    const historic = {
      ...credit,
      source: { sourceId: "old", attribution: { provider: "Old", license: credit.license } },
    };
    const input = {
      provenance: { sourceFormat: source.format, upstream: [captured, credit, historic, captured] },
    };
    const before = structuredClone(input);
    const derived = upstreamOf(stamp, "warm").licensing;
    const { upstream } = stamp(input).provenance as { upstream: { licensing?: Licensing }[] };
    expect(upstream).toStrictEqual([
      captured,
      { ...credit, licensing: derived },
      historic,
      captured,
    ]);
    expect(upstream[0]?.licensing).toBe(licensing);
    expect(upstream[2]).toBe(historic);
    expect(Object.isFrozen(licensing)).toBe(false);
    expect(input).toStrictEqual(before);
    expect(() =>
      stamp({
        provenance: { sourceFormat: source.format, upstream: [{ ...credit, publisher: "" }] },
      }),
    ).toThrow();
  });

  it("bounds reuse by distinct pairs even when all licences name one publisher", () => {
    const stamp = attributionStamp(source);
    const upstream = Array.from({ length: 129 }, (_, i) => ({
      publisher: "Grid",
      license: `term-${i}`,
    }));
    const read = () =>
      (
        stamp({ provenance: { sourceFormat: source.format, upstream } }).provenance as {
          upstream: { licensing: Licensing }[];
        }
      ).upstream;
    const first = read();
    const second = read();
    expect(second).toStrictEqual(first);
    expect(second[0]!.licensing).toBe(first[0]!.licensing);
    expect(second[128]!.licensing).not.toBe(first[128]!.licensing);
  });

  it("seals the same charging site and content hash as independently captured credits", () => {
    const feed = repoFeed("it-agid-pun-charging");
    const recordedAt = "2026-11-07T12:00:00Z";
    const opts = { instanceId: "test.example.org", recordedAt, revision: 1 };
    const stamp = attributionStamp(feed, new Date(recordedAt));
    const upstream = [
      { publisher: "Grid", license: "CC-BY-4.0" },
      { publisher: "Grid", license: "CC0-1.0" },
      { publisher: "Other", license: "CC-BY-4.0" },
      { publisher: "Grid" },
    ];
    const site = { stationId: "station", point: [8.95, 39.29] as [number, number], evses: [] };
    const expected = upstream.map(({ publisher, license }) => ({
      publisher,
      ...(license === undefined ? {} : { license }),
      licensing: captureLicensing({
        id: feed.id,
        name: publisher,
        license: license ?? "NOASSERTION",
      }),
    }));
    const reference = stampAttribution(
      siteDraft(feed, { ...site, upstream: expected }, recordedAt),
      feed,
      new Date(recordedAt),
    );
    const draft = siteDraft(feed, { ...site, upstream }, recordedAt);
    stamp(draft);
    const actual = stamp(draft);
    expect(actual).toStrictEqual(reference);
    const sealed = sealRecord(registry, actual, opts);
    expect(sealed.ok).toBe(true);
    expect(sealed).toStrictEqual(sealRecord(registry, reference, opts));
  });
});

it("captures every configured and disabled feed's reviewed metadata without losing declarations", async () => {
  const { REPO_CATALOG } = await import("./helpers/catalog.js");
  for (const feed of [
    ...REPO_CATALOG.feeds,
    ...REPO_CATALOG.discovered,
    ...REPO_CATALOG.disabled,
  ]) {
    const captured = captureLicensing(feed);
    expect(captured.declarations?.[0]?.text, feed.id).toBe(feed.license);
    expect(captured.bindings[0]?.subject, feed.id).toBe(feed.name);
    if (feed.terms?.notice) expect(captured.bindings[0]?.notice, feed.id).toBe(feed.terms.notice);
    // A reviewer's note is for operators, never part of the credit.
    expect(captured.bindings[0]?.conditions, feed.id).toBeUndefined();
  }
});

it("captures the actual national issuer of a MeteoAlarm warning without changing its grant", () => {
  const stamped = stampAttribution(
    {
      provenance: {
        sourceFormat: "meteoalarm",
        attribution: { publisher: { name: "Actual NMHS", url: "https://warning.test/" } },
      },
    },
    { ...source, domain: "hazards", format: "meteoalarm" },
  );
  expect(
    Attribution.parse((stamped.provenance as { attribution: unknown }).attribution).publisher?.name,
  ).toBe("Actual NMHS");
  expect(stamped).toMatchObject({
    provenance: {
      attribution: { publisher: { name: "Actual NMHS", url: "https://warning.test/" } },
    },
  });
});

it("puts a record taken from a publisher of its own under that publisher's licence", () => {
  const ocm = repoFeed("ocm-charging") as CatalogFeed;
  const stamped = (upstream: object[]) =>
    Attribution.parse(
      (
        stampAttribution({ provenance: { sourceFormat: "ocm", upstream } }, ocm).provenance as {
          attribution: unknown;
        }
      ).attribution,
    );
  const attribution = stamped([{ publisher: "National registry", license: "OGL-UK-3.0" }]);
  expect(attribution).toMatchObject({
    provider: expect.stringContaining("Open Charge Map"),
    publisher: { name: "National registry" },
    license: "OGL-UK-3.0",
    licenseUrl: "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
    licensing: {
      bindings: [{ subject: "National registry", license: { expression: "OGL-UK-3.0" } }],
    },
    // The terms Open Charge Map sets on its answers still hold.
    rights: { source_redistribution: "no", commercial_use: "yes", evidence_version: "OGL-UK-3.0" },
  });
  // None, one that sells by permission only, and two at once.
  for (const upstream of [
    [],
    [{ publisher: "Importer" }],
    [{ publisher: "Importer", license: "LicenseRef-opendata-swiss-terms-by-ask" }],
    [
      { publisher: "A", license: "CC-BY-4.0" },
      { publisher: "B", license: "CC-BY-4.0" },
    ],
  ])
    expect(() => stamped(upstream)).toThrow(/no one publisher and licence/);
});

it("stamps one poll's drafts with one attribution, unless a draft names its own publisher", () => {
  const stamp = attributionStamp({ ...source, domain: "hazards", format: "meteoalarm" });
  const attributionOf = (draft: Record<string, unknown>) =>
    (stamp(draft).provenance as { attribution: unknown }).attribution;
  const first = attributionOf({ provenance: { sourceFormat: "meteoalarm", recordId: "a" } });
  const second = attributionOf({ provenance: { sourceFormat: "meteoalarm", recordId: "b" } });
  const issued = attributionOf({
    provenance: {
      sourceFormat: "meteoalarm",
      recordId: "c",
      attribution: { publisher: { name: "Actual NMHS" } },
    },
  });
  expect(second).toBe(first);
  expect(first).toEqual(
    (
      stampAttribution(
        { provenance: { sourceFormat: "meteoalarm" } },
        { ...source, domain: "hazards", format: "meteoalarm" },
      ).provenance as {
        attribution: unknown;
      }
    ).attribution,
  );
  expect(issued).not.toBe(first);
  expect(issued).toMatchObject({ publisher: { name: "Actual NMHS" } });
});

it("takes no publisher that is not valid, nor one from a slot whose records name none", () => {
  const publisherOf = (publisher: unknown, format: string, domain: string) =>
    Attribution.parse(
      (
        stampAttribution(
          { provenance: { sourceFormat: format, attribution: { publisher } } },
          { ...source, domain, format },
        ).provenance as { attribution: unknown }
      ).attribution,
    ).publisher;
  expect(publisherOf({ name: "Actual NMHS" }, "meteoalarm", "hazards")).toEqual({
    name: "Actual NMHS",
  });
  expect(publisherOf({ name: "x".repeat(1001) }, "meteoalarm", "hazards")).toBeUndefined();
  expect(publisherOf({ name: "Someone else" }, "nws", "hazards")).toBeUndefined();
});

describe("National Highways acquisition terms", () => {
  it("publishes the custom reuse grant without asserting indefinite retention or catalogue admission", () => {
    const feed = repoFeed("gb-nationalhighways-events");
    const attr = Attribution.parse(
      (
        stampAttribution({ provenance: { sourceFormat: feed.format } }, feed).provenance as {
          attribution: unknown;
        }
      ).attribution,
    );
    expect(attr.license).toBe("LicenseRef-National-Highways-Transport-Data-Feeds");
    expect(attr.licensing?.bindings[0]?.license).toEqual({
      kind: "custom",
      namespace: "openconditions:licences",
      id: "LicenseRef-National-Highways-Transport-Data-Feeds",
      name: "National Highways Transport Data Feeds Licence (OGL v2.0 with NH amendments)",
      url: "https://developer.data.nationalhighways.co.uk/terms",
    });
    expect(feed.rights).toEqual({
      display: true,
      redistribution: true,
      derivedRedistribution: true,
      commercialUse: true,
      attributionRequired: true,
      changeNotice: false,
      retention: null,
      shareAlike: false,
    });
    expect(feed.restricted).toBe(false);
    expect(isPublicLicense(attr.license)).toBe(true);
    expect(admitsCatalogChild(feed.rights)).toBe(false);
    expect(attr.rights).toMatchObject({
      source_redistribution: "yes",
      derived_redistribution: "yes",
      commercial_use: "yes",
      attribution_required: "yes",
      retention: "unknown",
      evidence_origin: "https://developer.data.nationalhighways.co.uk/terms",
      reviewed_at: "2026-10-14T00:00:00.000Z",
    });
  });

  it("captures the exact acknowledgement and unresolved placement, and keeps the terms reading for operators", () => {
    const feed = repoFeed("gb-nationalhighways-events");
    const attr = Attribution.parse(
      (
        stampAttribution({ provenance: { sourceFormat: feed.format } }, feed).provenance as {
          attribution: unknown;
        }
      ).attribution,
    );
    expect(attr.provider).toBe("Powered by National Highways’ Transport Data Feeds");
    const binding = attr.licensing?.bindings[0];
    expect(binding?.notice).toBe("Powered by National Highways’ Transport Data Feeds");
    expect(binding?.attribution).toMatchObject({ placement: "visible", basis: "unresolved" });
    expect(binding?.conditions).toBeUndefined();
    const conditions = feed.terms?.note ?? "";
    expect(conditions).toMatch(/paragraph 19.*copy.*distribut.*adapt.*commercial/i);
    expect(conditions).toMatch(/paragraph 20.*brand.*registration/i);
    expect(conditions).toMatch(
      /paragraph 21e.*separate written permission.*automated.*unverified/i,
    );
    expect(conditions).toMatch(/paragraph 21c.*rights.*end/i);
  });

  it("reacquires identical payloads after the feed terms change and restamps retained records", async () => {
    const feed = repoFeed("gb-nationalhighways-events");
    const old: CatalogFeed = {
      ...feed,
      license: "OGL-UK-3.0",
      licenseUrl: "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
      attribution: "Contains National Highways data © Crown copyright and database right",
      terms: undefined,
      rights: effectiveRights("OGL-UK-3.0"),
    };
    const state = createFetchState();
    const conditionalHeaders: (string | null)[] = [];
    const fetchFn: typeof fetch = async (_input, init) => {
      const conditional = new Headers(init?.headers).get("If-None-Match");
      conditionalHeaders.push(conditional);
      return conditional
        ? new Response(null, { status: 304 })
        : new Response("unchanged NH payload", { headers: { ETag: '"same-payload"' } });
    };
    const credentials = { "gb-nationalhighways-events.api_key": "test-key" };
    const options = { state, credentials };
    const first = await fetchEndpoint(old, "main", fetchFn, options);
    expect(first.status).toBe("fetched");
    if (first.status !== "fetched") throw new Error("expected initial payload");
    first.accept();
    expect((await fetchEndpoint(old, "main", fetchFn, options)).status).toBe("not-modified");
    const refreshed = await fetchEndpoint(feed, "main", fetchFn, options);
    expect(refreshed.status).toBe("fetched");
    if (refreshed.status !== "fetched") throw new Error("expected reacquired payload");
    expect(refreshed.buffers).toEqual(first.buffers);
    expect(conditionalHeaders).toEqual([null, '"same-payload"', null]);
    const retained = stampAttribution(
      situationDraft("nh-record", { provenance: { sourceFormat: feed.format } }, feed.id),
      old,
    );
    const updated = stampAttribution(retained, feed);
    const attr = Attribution.parse((updated.provenance as { attribution: unknown }).attribution);
    expect(attr.licensing?.bindings[0]?.notice).toBe(
      "Powered by National Highways’ Transport Data Feeds",
    );
    expect(attr.license).toBe("LicenseRef-National-Highways-Transport-Data-Feeds");
    expect(contentHash(updated)).not.toBe(contentHash(retained));
    expect(
      Attribution.parse((retained.provenance as { attribution: unknown }).attribution).license,
    ).toBe("OGL-UK-3.0");
  });
});
