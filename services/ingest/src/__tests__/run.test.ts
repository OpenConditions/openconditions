import { readFileSync } from "node:fs";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectSnapshotCompleteness } from "../importers/child/snapshot-inspection.js";
import { attributionStamp, stampAttribution } from "../pipeline/publish.js";
import { createOpenlrClient, guardedFeedFetch } from "../pipeline/run.js";
import { feedFetch } from "../pipeline/run-types.js";
import { repoFeed, testFeed } from "./helpers/catalog.js";
import { fakeLookup } from "./helpers/on-demand.js";

type SnapshotSource = Pick<CatalogFeed, "snapshot">;

describe("createOpenlrClient", () => {
  let savedUrl: string | undefined;

  beforeEach(() => {
    savedUrl = process.env["OPENLR_RESOLVER_URL"];
  });

  afterEach(() => {
    if (savedUrl === undefined) {
      delete process.env["OPENLR_RESOLVER_URL"];
    } else {
      process.env["OPENLR_RESOLVER_URL"] = savedUrl;
    }
  });

  it("returns null when OPENLR_RESOLVER_URL is not set", () => {
    delete process.env["OPENLR_RESOLVER_URL"];
    expect(createOpenlrClient()).toBeNull();
  });

  it("returns null when OPENLR_RESOLVER_URL is an empty string", () => {
    process.env["OPENLR_RESOLVER_URL"] = "";
    expect(createOpenlrClient()).toBeNull();
  });

  it("returns a MapMatchClient when OPENLR_RESOLVER_URL is set", () => {
    process.env["OPENLR_RESOLVER_URL"] = "https://openlr.example.com";
    const client = createOpenlrClient();
    expect(client).not.toBeNull();
    expect(typeof client!.resolve).toBe("function");
  });
});

describe("stampAttribution", () => {
  it("writes the catalogue's lineage and exact rights into a situation's attribution", () => {
    const draft = {
      id: "oc:situation:wzdx-kansas:1",
      provenance: {
        origin: "feed",
        sourceId: "wzdx-kansas",
        sourceFormat: "wzdx",
        attribution: { provider: "a payload claim", license: "a payload claim" },
      },
    };
    const stamped = stampAttribution(
      draft,
      testFeed({
        id: "wzdx-kansas",
        format: "wzdx",
        attribution: "Kansas DOT",
        license: "CC0-1.0",
        parentSourceId: "us-wzdx-events",
        terms: {
          url: "https://example.test/kansas-terms",
          reviewedAt: "2026-09-11",
        },
      }),
    );

    expect((stamped["provenance"] as { attribution: unknown }).attribution).toMatchObject({
      provider: "Kansas DOT",
      license: "CC0-1.0",
      parentSourceId: "us-wzdx-events",
      childSourceId: "wzdx-kansas",
      policyIds: ["us-wzdx-events", "wzdx-kansas"],
      rights: {
        source_redistribution: "yes",
        derived_redistribution: "yes",
        commercial_use: "yes",
        attribution_required: "no",
        retention: "yes",
        evidence_origin: "https://example.test/kansas-terms",
        evidence_version: "CC0-1.0",
        reviewed_at: "2026-09-11T00:00:00.000Z",
      },
    });
  });

  it("credits each reading with the year it was observed, one attribution per year", () => {
    const feed = testFeed({
      id: "eumetsat-slstr-fires",
      domain: "hazards",
      format: "slstr-frp",
      attribution: "Contains modified Copernicus Sentinel data {year}, processed by EUMETSAT",
      license: "LicenseRef-Copernicus-Sentinel-Data",
    });
    const reading = (time: Record<string, string> | undefined) => ({
      id: "oc:observation:eumetsat-slstr-fires:1",
      provenance: { origin: "feed", sourceId: feed.id, sourceFormat: feed.format },
      ...(time ? { phenomenonTime: time } : {}),
    });
    const stamp = attributionStamp(feed, new Date("2027-01-01T00:20:00Z"));
    const [late, early, interval, undated] = [
      reading({ instant: "2026-12-31T23:58:00Z" }),
      reading({ instant: "2027-01-01T00:04:00Z" }),
      reading({ start: "2026-12-31T23:00:00Z", end: "2027-01-01T00:00:00Z" }),
      reading(undefined),
    ].map(
      (draft) => (stamp(draft)["provenance"] as { attribution: { provider: string } }).attribution,
    );
    expect(late?.provider).toBe(
      "Contains modified Copernicus Sentinel data 2026, processed by EUMETSAT",
    );
    expect(early?.provider).toBe(
      "Contains modified Copernicus Sentinel data 2027, processed by EUMETSAT",
    );
    expect(interval).toBe(late);
    // A draft that states no time is credited with the poll's year.
    expect(undated).toBe(early);
  });
});

describe("inspectSnapshotCompleteness", () => {
  const source = {
    id: "complete-open511",
    snapshot: { completeness: "complete", recordsPath: "events" },
  } as SnapshotSource;

  it("recognizes a structurally valid complete empty snapshot", () => {
    expect(inspectSnapshotCompleteness(source, [Buffer.from('{"events":[]}')])).toEqual({
      complete: true,
      inputRecords: 0,
    });
  });

  it("rejects a 200 body missing the declared record collection", () => {
    expect(() => inspectSnapshotCompleteness(source, [Buffer.from('{"message":"ok"}')])).toThrow(
      /events.*array/,
    );
  });

  it("rejects a declared total that does not match retrieved records", () => {
    expect(() =>
      inspectSnapshotCompleteness(
        { ...source, snapshot: { ...source.snapshot!, totalCountPath: "pagination.total" } },
        [Buffer.from('{"events":[{}],"pagination":{"total":2}}')],
      ),
    ).toThrow(/declared 2.*retrieved 1/);
  });

  it("says that records came twice where the declared total counts them", () => {
    const counted = { ...source.snapshot!, totalCountPath: "total" };
    const body = (events: unknown[]) => [Buffer.from(JSON.stringify({ total: 3, events }))];
    const inspect = (snapshot: SnapshotSource["snapshot"], events: unknown[]) =>
      inspectSnapshotCompleteness({ ...source, snapshot }, body(events)).repeated;
    const named = [{ id: 1, at: 1 }, { id: 2 }, { id: 1, at: 2 }];
    expect(inspect({ ...counted, idPath: "id" }, named)).toBe(1);
    expect(inspect({ ...counted, idPath: ["party", "id"] }, named)).toBeUndefined();
    expect(inspect(counted, named)).toBeUndefined();
    expect(inspect(counted, [{ id: 1 }, { id: 1 }, { id: 1 }])).toBe(2);
  });

  const datex = {
    id: "complete-datex",
    snapshot: {
      completeness: "complete",
      rootElement: "d2LogicalModel",
      publicationElement: "payloadPublication",
      publicationType: "SituationPublication",
      recordElement: "situationRecord",
    },
  } as SnapshotSource;

  it("recognizes a validated DATEX document with zero situation records", () => {
    const xml = Buffer.from(
      '<?xml version="1.0"?><d2LogicalModel xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><payloadPublication xsi:type="SituationPublication"><publicationTime>2026-09-11T00:00:00Z</publicationTime></payloadPublication></d2LogicalModel>',
    );

    expect(inspectSnapshotCompleteness(datex, [xml])).toEqual({
      complete: true,
      inputRecords: 0,
    });
  });

  it("rejects malformed XML before it can authorize an empty DATEX publication", () => {
    expect(() => inspectSnapshotCompleteness(datex, [Buffer.from("<d2LogicalModel>")])).toThrow(
      /Invalid XML/,
    );
  });

  it("rejects unrelated well-formed XML before it can authorize an empty publication", () => {
    expect(() =>
      inspectSnapshotCompleteness(datex, [Buffer.from("<html><body>maintenance</body></html>")]),
    ).toThrow(/d2LogicalModel/);
  });
});

describe("inspectSnapshotCompleteness — a DATEX II v3 publication at the root", () => {
  const xml = readFileSync(
    new URL(
      "../../../../packages/roads/src/__tests__/fixtures/cita-lu/situations.xml",
      import.meta.url,
    ),
  );
  const cita = repoFeed("lu-cita-events");

  it("counts the records of CITA's root SituationPublication", () => {
    expect(inspectSnapshotCompleteness(cita, [xml])).toEqual({
      complete: true,
      inputRecords: 7,
    });
  });

  it("still refuses a root of another publication type", () => {
    const other = Buffer.from(
      xml.toString("utf8").replace('xsi:type="sit:SituationPublication"', 'xsi:type="sit:Other"'),
    );
    expect(() => inspectSnapshotCompleteness(cita, [other])).toThrow(/SituationPublication/);
  });
});

describe("inspectSnapshotCompleteness — the real NDW descriptor", () => {
  const xml = readFileSync(
    new URL(
      "../../../../packages/roads/src/__tests__/fixtures/ndw/restrictions-v3.xml",
      import.meta.url,
    ),
  );
  const ndw = repoFeed("nl-ndw-events");

  it("accounts for every situation record in the reviewed capture", () => {
    expect(inspectSnapshotCompleteness(ndw, [xml])).toEqual({
      complete: true,
      inputRecords: 6,
    });
  });

  it("treats a valid publication with no situations as an explicit withdrawal", () => {
    // Remove only the situations, keeping the real envelope and publication
    // metadata: an empty publication is a withdrawal, not a malformed document.
    const empty = Buffer.from(
      xml.toString("utf8").replace(/<sit:situation\b[\s\S]*<\/sit:situation>/, ""),
    );
    expect(inspectSnapshotCompleteness(ndw, [empty])).toEqual({
      complete: true,
      inputRecords: 0,
    });
  });

  it.each([
    ["truncated XML", "<mc:messageContainer>"],
    ["an HTML maintenance page", "<html><body>maintenance</body></html>"],
    [
      "the wrong publication type",
      '<?xml version="1.0"?><messageContainer xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><payload xsi:type="sit:SituationPublicationOther"/></messageContainer>',
    ],
    [
      "the wrong root element",
      '<?xml version="1.0"?><d2LogicalModel xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><payload xsi:type="sit:SituationPublication"/></d2LogicalModel>',
    ],
  ])("rejects %s rather than clearing the source", (_label, body) => {
    expect(() => inspectSnapshotCompleteness(ndw, [Buffer.from(body)])).toThrow();
  });
});

describe("feedFetch", () => {
  it("asks for the public files beside an offer without the feed's credentials", async () => {
    const feed = testFeed({
      id: "xx-offer-flow",
      auth: { kind: "header-key", header: "X-Key", credential: "key" },
      credentials: { key: { title: "Key" } },
      endpoints: {
        main: { url: "https://api.example.com/", cadenceSec: 60 },
        sites: {
          reference: { kind: "mobilithek", offerId: "1", fileNamePrefix: "a" },
          decoder: "datex2-sites",
          cadenceSec: 60,
        },
      },
    });
    const sent: (string | null)[] = [];
    const deps = {
      fetch: (async (_input, init) => {
        sent.push(new Headers(init?.headers).get("x-key"));
        return new Response("ok");
      }) as typeof fetch,
      lookup: fakeLookup,
      credentials: { "xx-offer-flow.key": "hunter22" },
    };
    await feedFetch(feed, deps, "main")("https://api.example.com/");
    await feedFetch(feed, deps, "sites")("https://mobilithek.info/file");
    expect(sent).toEqual(["hunter22", null]);
  });
});

describe("guardedFeedFetch — an endpoint's own time limit", () => {
  const slow = (async (_url: string | URL | Request, init?: RequestInit) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 300);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal!.reason);
      });
    });
    return new Response("late");
  }) as typeof fetch;
  let timeout: string | undefined;
  beforeEach(() => {
    timeout = process.env["OPENCONDITIONS_FETCH_TIMEOUT_MS"];
    process.env["OPENCONDITIONS_FETCH_TIMEOUT_MS"] = "100";
  });
  afterEach(() => {
    if (timeout === undefined) delete process.env["OPENCONDITIONS_FETCH_TIMEOUT_MS"];
    else process.env["OPENCONDITIONS_FETCH_TIMEOUT_MS"] = timeout;
  });

  it("waits for a slow publisher as long as its endpoint allows", async () => {
    const res = await guardedFeedFetch(
      { fetch: slow, lookup: fakeLookup },
      { timeoutSec: 2 },
    )("https://slow.example.com/");
    expect(await res.text()).toBe("late");
  });

  it("keeps the operator's limit otherwise, and an endpoint never shortens it", async () => {
    await expect(
      guardedFeedFetch({ fetch: slow, lookup: fakeLookup })("https://slow.example.com/"),
    ).rejects.toThrow(/timed out after 100ms/);
    process.env["OPENCONDITIONS_FETCH_TIMEOUT_MS"] = "2000";
    const res = await guardedFeedFetch(
      { fetch: slow, lookup: fakeLookup },
      { timeoutSec: 0.01 },
    )("https://slow.example.com/");
    expect(await res.text()).toBe("late");
  });
});
