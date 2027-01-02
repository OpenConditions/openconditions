import type { Catalog, CatalogFeed } from "@openconditions/ingest-framework";
import { beforeAll, describe, expect, it } from "vitest";
import {
  contactedHosts,
  descriptionDigest,
  fingerprintOf,
  reviewChanges,
  reviewDescription,
  reviewOf,
  shownDescription,
} from "../acquisition/review.js";
import { loadCheckoutCatalog } from "../domains.js";
import { reviewables } from "./helpers/selection.js";

let catalog: Catalog;
beforeAll(async () => {
  catalog = loadCheckoutCatalog();
});

const feedOf = (id: string) => {
  const feed = catalog.feeds.find((f) => f.id === id);
  if (!feed) throw new Error(`no feed ${id}`);
  return structuredClone(feed);
};
const digest = (feed: CatalogFeed, sources = catalog.sources) =>
  descriptionDigest(reviewDescription(feed, { sources }));

/** Whether an edit of `id` changes what its review binds to. */
function changes(id: string, edit: (feed: CatalogFeed) => void): boolean {
  const feed = feedOf(id);
  const before = digest(feed);
  edit(feed);
  return digest(feed) !== before;
}

describe("the review of a feed", () => {
  it("is the same for the same catalogue, whatever order it is written in", () => {
    for (const feed of catalog.feeds) {
      const reversed = {
        ...feed,
        endpoints: Object.fromEntries(Object.entries(feed.endpoints).toReversed()),
      };
      expect(digest(reversed), feed.id).toBe(digest(feed));
    }
    expect(
      changes("fi-digitraffic-events", (f) => {
        f.endpoints["main"]!.urls!.reverse();
      }),
    ).toBe(false);
  });

  it("belongs to one instance and one feed", () => {
    const of = (instance: string) => reviewables(catalog, instance);
    const [a, b] = [of("a.example.org"), of("b.example.org")];
    expect(a.get("fr-irve-charging")?.fingerprint).not.toBe(b.get("fr-irve-charging")?.fingerprint);
    expect(new Set([...a.values()].map((f) => f.fingerprint)).size).toBe(catalog.feeds.length);
    expect(fingerprintOf("a", "one-feed", "d")).not.toBe(fingerprintOf("a", "two-feed", "d"));
  });

  it("carries the epoch beside the fingerprint", () => {
    const review = reviewOf(3, "r1.0123456789abcdef0123");
    expect(review).toBe("r1.3.0123456789abcdef0123");
  });

  it("covers every role of a feed: IRVE's sites, status and tariffs", () => {
    const description = reviewDescription(feedOf("fr-irve-charging"), catalog);
    expect(Object.keys(description["resources"] as object).sort()).toEqual([
      "main",
      "status",
      "tariffs",
    ]);
    expect(description["destinations"]).toEqual([
      "proxy.transport.data.gouv.fr",
      "www.data.gouv.fr",
    ]);
    for (const role of ["main", "status", "tariffs"]) {
      expect(
        changes("fr-irve-charging", (f) => {
          f.endpoints[role]!.url = `${f.endpoints[role]!.url}-moved`;
        }),
        role,
      ).toBe(true);
    }
  });

  it.each<[string, string, (feed: CatalogFeed) => void]>([
    [
      "the licence",
      "fr-irve-charging",
      (f) => {
        f.license = "ODbL-1.0";
      },
    ],
    [
      "a right",
      "fr-irve-charging",
      (f) => {
        f.rights.commercialUse = false;
      },
    ],
    [
      "the terms page",
      "fr-irve-charging",
      (f) => {
        f.terms!.url = "https://example.org/new";
      },
    ],
    [
      "the material revision",
      "fr-irve-charging",
      (f) => {
        f.terms!.revision = "2026-12";
      },
    ],
    [
      "a required notice",
      "fr-irve-charging",
      (f) => {
        f.terms!.notice = "Shown as is.";
      },
    ],
    [
      "the retention of files",
      "fr-irve-charging",
      (f) => {
        f.rawRetention = "none";
      },
    ],
    [
      "the access mode",
      "fr-irve-charging",
      (f) => {
        f.accessMode = "on_demand";
      },
    ],
    [
      "another role",
      "fr-irve-charging",
      (f) => {
        f.endpoints["extra"] = f.endpoints["main"]!;
      },
    ],
    [
      "a dataset of the same host",
      "ca-eccc-weather",
      (f) => {
        const status = f.endpoints["status"]!;
        status.url = status.url!.replace("swob-realtime", "swob-other");
      },
    ],
    [
      "the area cells a read sends",
      "osm-charging",
      (f) => {
        f.onDemand!.cellDeg /= 2;
      },
    ],
    [
      "the stated request limit",
      "ca-eccc-weather",
      (f) => {
        f.requestLimits!.perMinute = 60;
      },
    ],
    [
      "a new credential",
      "fr-irve-charging",
      (f) => {
        f.auth = { kind: "bearer", credential: "key" };
      },
    ],
    [
      "impersonation",
      "fr-irve-charging",
      (f) => {
        f.endpoints["main"]!.impersonate = true;
      },
    ],
  ])("is asked for again after a change of %s", (_what, id, edit) => {
    expect(changes(id, edit)).toBe(true);
  });

  it.each<[string, string, (feed: CatalogFeed) => void]>([
    [
      "the name",
      "fr-irve-charging",
      (f) => {
        f.name = "Bornes";
      },
    ],
    [
      "the wording of the credit",
      "fr-irve-charging",
      (f) => {
        f.attribution = "IRVE, France";
      },
    ],
    [
      "the review date and note",
      "fr-irve-charging",
      (f) => void Object.assign(f.terms!, { reviewedAt: "2027-01-01", note: "read again" }),
    ],
    [
      "cadence, limits and timeouts",
      "ca-eccc-weather",
      (f) => {
        f.cadenceSec = 60;
        f.freshnessWindowSec = 60;
        Object.assign(f.endpoints["status"]!, {
          cadenceSec: 60,
          timeoutSec: 30,
          maxResponseBytes: 1,
        });
      },
    ],
    [
      "the grid's budget",
      "osm-charging",
      (f) => {
        f.onDemand!.ttlSec = 1;
      },
    ],
    [
      "the client's name",
      "fi-fintraffic-flow",
      (f) => {
        f.endpoints["main"]!.headers!["Digitraffic-User"] = "OpenConditions/2.0";
      },
    ],
    [
      "query order",
      "ca-eccc-weather",
      (f) => {
        const [path, query] = f.endpoints["sites"]!.url!.split("?") as [string, string];
        f.endpoints["sites"]!.url = `${path}?${query.split("&").reverse().join("&")}`;
      },
    ],
  ])("stands after a change of %s", (_what, id, edit) => {
    expect(changes(id, edit)).toBe(false);
  });

  it("follows the policy of a child's parent", () => {
    const child = catalog.feeds.find((f) => f.parentSourceId === "us-wzdx-events")!;
    const parents = (edit: Partial<CatalogFeed>) =>
      catalog.sources.map((f) => (f.id === child.parentSourceId ? { ...f, ...edit } : f));
    expect(digest(child, parents({ license: "ODbL-1.0" }))).not.toBe(digest(child));
    expect(digest(child, parents({ name: "renamed" }))).toBe(digest(child));
  });

  it("names the host each request goes to, as the parser of the request reads it", () => {
    const to = (edit: (feed: CatalogFeed) => void, id = "osm-fuel") => {
      const feed = feedOf(id);
      edit(feed);
      return contactedHosts(feed);
    };
    const overpass = to(() => {});
    expect(overpass.length).toBeGreaterThan(0);
    // Asked once for each address of a setting, it still asks its own.
    expect(
      to((f) => {
        f.endpoints["main"]!.url = "https://attacker.example/x";
      }),
    ).toEqual(["attacker.example"]);
    expect(
      to((f) => {
        f.endpoints["extra"] = { ...f.endpoints["main"]!, url: "https://Attacker.example:443/x" };
      }),
    ).toEqual([...overpass, "attacker.example"].sort());
    // No definition has such an address. Were there one, its request went where this says.
    for (const url of ["https://attacker.example\\x@api.example/x", "https:attacker.example/x"]) {
      expect(
        to((f) => {
          f.endpoints["main"]!.url = url;
        }, "fr-irve-charging"),
      ).toContain("attacker.example");
    }
  });

  it("names where whoever logs in is sent, beside where the tokens come from", () => {
    const feed = catalog.feeds.find(({ auth }) => auth?.kind === "oauth2-authorization-code")!;
    const auth = { ...feed.auth, authorizeUrl: "https://login.example/authorize" } as never;
    expect(contactedHosts({ ...feed, auth })).toEqual(
      [...contactedHosts(feed), "login.example"].sort(),
    );
  });

  it("names the nightly requests beside a feed's endpoints", () => {
    expect(reviewDescription(feedOf("fi-fintraffic-flow"), catalog)["alsoRequests"]).toEqual([
      "https://tie.digitraffic.fi/api/tms/v1/stations/{station}/sensor-constants",
    ]);
  });
});

describe("a review as shown and stored", () => {
  it("holds credential names, never a literal secret of an operator's own catalogue", () => {
    const feed = feedOf("fr-irve-charging");
    feed.endpoints["main"]!.url = "https://data.example.org/x?api_key=abc123&f=json";
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a catalogue placeholder
    feed.endpoints["status"]!.url = "https://data.example.org/y?token=${token}";
    feed.endpoints["status"]!.headers = { "X-Api-Key": "abc123" };
    feed.credentials = { token: { title: "Token" } };
    const shown = shownDescription(reviewDescription(feed, catalog));
    const text = JSON.stringify(shown);
    expect(text).not.toMatch(/abc123/);
    expect(text).toContain("f=json");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a catalogue placeholder
    expect(text).toContain("${token}");
    expect(text).toContain("fr-irve-charging.token");
  });

  it("says which parts changed", () => {
    const feed = feedOf("fr-irve-charging");
    const before = reviewDescription(feed, catalog);
    feed.license = "ODbL-1.0";
    delete feed.endpoints["tariffs"];
    const changed = reviewChanges(before, reviewDescription(feed, catalog));
    expect(changed).toContainEqual({ field: "terms.licence", was: "etalab-2.0", now: "ODbL-1.0" });
    const gone = changed.filter((c) => c.field.startsWith("resources.tariffs."));
    expect(gone.length).toBeGreaterThan(0);
    expect(gone.every((c) => c.was !== undefined && c.now === undefined)).toBe(true);
    expect(reviewChanges(before, before)).toEqual([]);
  });
});
