import {
  __resetSkips,
  type Cell,
  drainSkipped,
  type ParseOutput,
  type RecordDraft,
} from "@openconditions/ingest-framework";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ChargingCatalogFeed } from "../feed-schema.js";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { type Component, components, siteFor } from "./helpers/components.js";
import { chargingReaders } from "./helpers/readers.js";
import { sealFailures } from "./helpers/seal.js";

const FETCHED = "2026-10-06T03:00:00Z";

/** The fixture's POIs, each provider's licence one that lets its records pass on. */
function granted() {
  const pois = JSON.parse(fixture("ocm.json").toString("utf8")) as (Record<string, unknown> & {
    AddressInfo: Record<string, unknown>;
    DataProvider: object;
  })[];
  for (const poi of pois)
    Object.assign(poi.DataProvider, { License: "CC-BY-4.0", IsOpenDataLicensed: true });
  return pois;
}
const bodyOf = (pois: unknown[]) => Buffer.from(JSON.stringify(pois));

function parse(
  cell?: Cell,
  feed: ChargingCatalogFeed = catalogFeed("ocm-charging"),
  body: Buffer = fixture("ocm.json"),
): ParseOutput {
  const out = chargingReaders["ocm"]!.parse(
    feed,
    { main: [body] },
    {
      ...parseContext(FETCHED, 86400),
      endpointUrls: { main: feed.endpoints["main"]!.url! },
      ...(cell === undefined ? {} : { cell }),
    },
  );
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

const site = siteFor("ocm-charging");
const upstreamOf = (draft: RecordDraft | undefined) =>
  (draft?.["provenance"] as { upstream?: { license?: string }[] } | undefined)?.upstream;
const CONTRIBUTORS = { publisher: "Open Charge Map Contributors", license: "CC-BY-4.0" };
const plugs = (draft: RecordDraft | undefined) =>
  components(draft)
    .filter((c) => c.kind === "connector")
    .map((c) => {
      const { kind: _, v: __, ...details } = c.details;
      return [c.key, details];
    });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ocm", () => {
  test("OCM: a record comes under its provider's licence, and without one that lets it pass on it is left out", () => {
    drainSkipped("ocm-charging");
    const out = parse();
    // Oplaadpalen.nl is CC BY-NC-SA, CarStations.com names no licence.
    expect(out.features.map((f) => String(f["id"]).split(":").pop())).toEqual([
      "77677",
      "311421",
      "8538",
    ]);
    expect(drainSkipped("ocm-charging")).toEqual({ unlicensed: 2 });
    for (const feature of out.features) expect(upstreamOf(feature)).toEqual([CONTRIBUTORS]);

    const under = (provider: object) => {
      const pois = granted();
      for (const poi of pois) Object.assign(poi.DataProvider, provider);
      const { features } = parse(undefined, undefined, bodyOf(pois));
      return features.map((f) => upstreamOf(f)?.[0]?.license);
    };
    // A licence by its page alone, and one its provider does not call open.
    const License = "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/";
    expect(under({ License })).toEqual(Array(5).fill("OGL-UK-3.0"));
    expect(under({ License, IsOpenDataLicensed: false })).toEqual([]);
    // Open, but commercial use asks for permission.
    expect(under({ License: "LicenseRef-opendata-swiss-terms-by-ask" })).toEqual([]);
    drainSkipped("ocm-charging");
  });

  test("OCM: a provider's flag of open data opens nothing, and a full answer is cut short whatever is left of it", () => {
    drainSkipped("ocm-charging");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const [neudorf] = JSON.parse(fixture("ocm.json").toString("utf8")) as Record<string, object>[];
    const from = (DataProvider: object) => ({ ...neudorf, DataProvider });
    // Oplaadpalen.nl as the API gives it: flagged as open, under CC BY-NC-SA 3.0.
    expect(neudorf!["DataProvider"]).toMatchObject({
      Title: "Oplaadpalen.nl",
      IsOpenDataLicensed: true,
      License: expect.stringContaining("by-nc-sa/3.0"),
    });
    const closed = [
      neudorf!["DataProvider"]!,
      // A provider without a licence, whatever its flag says.
      ...[true, null, false].map((IsOpenDataLicensed) => ({
        Title: "CHAdeMO Japan",
        License: null,
        IsOpenDataLicensed,
      })),
    ];
    for (const provider of closed) {
      const out = parse(undefined, undefined, bodyOf([from(provider)]));
      const { Title, License } = provider as { Title: string; License: string | null };
      expect(out).toMatchObject({
        features: [],
        unlicensed: {
          sources: [{ source: Title, ...(License === null ? {} : { license: License }) }],
        },
      });
      expect(drainSkipped("ocm-charging"), JSON.stringify(provider)).toEqual({ unlicensed: 1 });
    }
    // The cap counts what Open Charge Map answers, not what may be published of it.
    const answer = (length: number) =>
      parse(
        undefined,
        undefined,
        bodyOf(Array.from({ length }, (_, i) => ({ ...from(closed[1]!), ID: i + 1 }))),
      );
    expect(answer(999).truncated).toBeUndefined();
    expect(answer(1000)).toMatchObject({ features: [], truncated: true });
    drainSkipped("ocm-charging");
  });

  test("OCM: the providers of its reference data stand as their own words allow", () => {
    const providers = JSON.parse(fixture("ocm-providers.json").toString("utf8")) as {
      ID: number;
      IsOpenDataLicensed: boolean;
      License: string | null;
    }[];
    const [poi] = JSON.parse(fixture("ocm.json").toString("utf8")) as Record<string, object>[];
    const standing: Record<string, number[]> = {};
    for (const provider of providers) {
      const body = JSON.stringify([
        { ...poi, DataProvider: { ...poi!["DataProvider"], ...provider } },
      ]);
      const out = parse(undefined, undefined, Buffer.from(body));
      const license = upstreamOf(out.features[0])?.[0]?.license ?? "left out";
      standing[license] = [...(standing[license] ?? []), provider.ID];
    }
    drainSkipped("ocm-charging");
    expect(providers).toHaveLength(107);
    const { "CC0-1.0": zero, "left out": out, ...others } = standing;
    expect(others).toEqual({
      "CC-BY-4.0": [1, 19, 29, 32],
      "LicenseRef-NLR-Developer-Network-Terms": [2],
      "OGL-UK-2.0": [18],
      "CC-BY-3.0": [24],
      "LicenseRef-Licence-Ouverte-1.0": [28],
    });
    expect(zero).toHaveLength(53);
    // Nobody can tell what these allow, or they keep commercial use. Open Charge Map
    // itself calls none of the others open, whatever they say beside it.
    const open = providers.filter((p) => p.IsOpenDataLicensed).map(({ ID }) => ID);
    expect(out?.filter((id) => open.includes(id))).toEqual([7, 25, 26, 30]);
    expect(out).toHaveLength(107 - 53 - 8);
  });

  test("OCM: an imported record is its provider's; a full object types its connectors", () => {
    const out = parse(undefined, undefined, bodyOf(granted()));
    const neudorf = site(out, "32021");
    // Its id is qualified by the provider.
    expect(neudorf?.["externalIds"]).toEqual([
      { scheme: "provider", id: "32021", authority: "ocm-charging/26" },
      // Open Charge Map's own id, which OSM tags `ref:ocm`, links the feeds.
      { scheme: "ocm", id: "32021" },
    ]);
    expect(neudorf).toMatchObject({
      name: [{ lang: "und", text: "Rue de Neudorf" }],
      operator: { name: [{ lang: "und", text: "Essent (NL)" }] },
      location: {
        geometry: { type: "Point", coordinates: [6.189275, 49.621391] },
        address: { street: "Rue de Neudorf", postalCode: "2517", city: "Scheidhof", country: "LU" },
      },
      lifecycle: "operational",
      details: {
        website: "http://www.essent.nl",
        tariffText: [{ lang: "und", text: "0.00 jaarabonnement" }],
      },
    });
    expect(neudorf).not.toHaveProperty("access");
    expect(plugs(neudorf)).toEqual(
      ["35532", "46145", "95315", "95316"].map((id) => [
        `${id}/1`,
        {
          standard: "IEC_62196_T2",
          format: "socket",
          powerType: "AC_1_PHASE",
          current: "ac",
          maxPowerKw: 11,
        },
      ]),
    );

    // The provider's own id of the record goes with its credit.
    const grandRapids = site(out, "7708");
    expect(upstreamOf(grandRapids)).toEqual([
      { publisher: "CarStations.com", recordId: "6779", license: "CC-BY-4.0" },
    ]);
    expect(grandRapids?.["lifecycle"]).toBe("unknown");
    expect(plugs(grandRapids)).toEqual([["5140/1", { standard: "IEC_62196_T1" }]]);

    // Open Charge Map's own contributors: the feed issued the id.
    const gric = site(out, "77677");
    expect(gric?.["externalIds"]).toEqual([
      { scheme: "provider", id: "77677", authority: "ocm-charging" },
      { scheme: "ocm", id: "77677" },
    ]);
    expect(upstreamOf(gric)).toEqual([CONTRIBUTORS]);
    expect(gric?.["access"]).toEqual({ audience: "public", payment: ["membership"] });
    expect(plugs(gric)).toEqual([
      ["112212/1", { standard: "CHADEMO", powerType: "DC", current: "dc", maxPowerKw: 50 }],
      [
        "112213/1",
        {
          standard: "IEC_62196_T2",
          format: "cable",
          powerType: "AC_3_PHASE",
          current: "ac",
          maxVoltage: 400,
          maxAmperage: 63,
          maxPowerKw: 43,
        },
      ],
      [
        "112214/1",
        { standard: "IEC_62196_T2_COMBO", powerType: "DC", current: "dc", maxPowerKw: 50 },
      ],
    ]);
    expect(out.observations).toEqual([]);
    expect(out.offers).toEqual([]);
  });

  test("OCM: Quantity is a group of identical charge points; a planned site is planned", () => {
    const out = parse();
    const belmont = site(out, "311421");
    expect(belmont?.["lifecycle"]).toBe("planned");
    expect(belmont?.["access"]).toEqual({ audience: "public" });
    expect(
      components(belmont)
        .filter((c) => c.kind === "evse")
        .map((c) => [c.key, c.details["quantity"]]),
    ).toEqual([
      ["600084", 4],
      ["600085", 2],
    ]);
    const fountainValley = site(out, "8538");
    expect(plugs(fountainValley)).toEqual([
      // "NACS / Tesla Supercharger", formally SAE J3400.
      ["5962/1", { standard: "SAE_J3400", powerType: "DC", current: "dc", maxPowerKw: 150 }],
    ]);
    expect(components(fountainValley)[0]?.details["quantity"]).toBe(16);
    expect(fountainValley).toMatchObject({
      operator: { name: [{ lang: "und", text: "Tesla (Tesla-only charging)" }] },
      details: { tariffText: [{ lang: "und", text: "$0.26/kWh; other tariffs for older cars" }] },
    });
  });

  test("OCM: a cell read keeps the cell's records, and a full answer warns of truncation", () => {
    const luxembourg: Cell = { id: "0.25/24/198", west: 6, south: 49.5, east: 6.25, north: 49.75 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pois = bodyOf(granted());
    const whole = parse(luxembourg, undefined, pois);
    expect(whole.features.map((f) => f["id"])).toEqual(["oc:feature:ocm-charging:32021"]);
    expect(whole.truncated).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();

    // Five results against a cap of five: the cell may hold more.
    const capped = catalogFeed("ocm-charging");
    const main = capped.endpoints["main"]!;
    capped.endpoints["main"] = {
      ...main,
      url: main.url!.replace("maxresults=1000", "maxresults=5"),
    };
    expect(parse(luxembourg, capped, pois).truncated).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/ocm-charging.*0\.25\/24\/198.*5/);
  });

  test("OCM: contacts, comments, photos, pay at location and IEC 60309 plugs by their current", () => {
    __resetSkips();
    const [poi] = granted();
    const address = poi!["AddressInfo"] as Record<string, unknown>;
    Object.assign(address, {
      AddressLine2: "Parking P2",
      StateOrProvince: "Esch-sur-Alzette",
      ContactTelephone1: "+352 123",
      AccessComments: "Ground floor",
    });
    poi!["GeneralComments"] = "Free for customers";
    poi!["UsageType"] = { ID: 5, Title: "Public - Pay At Location", IsPayAtLocation: true };
    poi!["MediaItems"] = [
      { ItemURL: "https://ocm.example/1.jpg", ItemThumbnailURL: "https://ocm.example/1s.jpg" },
      { ItemURL: "https://ocm.example/v.mp4", IsVideo: true },
    ];
    poi!["StatusType"] = { ID: 30, IsOperational: true, Title: "Temporarily Unavailable" };
    poi!["Connections"] = [
      { ID: 1, ConnectionTypeID: 35, Amps: 32, Reference: "LU*ABC*E1" },
      { ID: 2, ConnectionTypeID: 34, Amps: 16, Reference: "Bay 4" },
      { ID: 3, ConnectionTypeID: 35 },
    ];
    const out = parse(undefined, catalogFeed("ocm-charging"), Buffer.from(JSON.stringify([poi])));
    expect(drainSkipped("ocm-charging")).toEqual({});
    const draft = out.features[0];
    expect(draft).toMatchObject({
      lifecycle: "temporarily_closed",
      operator: { phone: "0800 377 36 83" },
      description: [{ text: "Free for customers" }],
      location: {
        address: { street: "Rue de Neudorf, Parking P2", region: "Esch-sur-Alzette" },
      },
      access: { audience: "public" },
      images: [
        {
          url: "https://ocm.example/1.jpg",
          category: "site",
          thumbnail: "https://ocm.example/1s.jpg",
        },
      ],
      details: {
        adHocCharging: true,
        hotline: "+352 123",
        directions: [{ text: "Ground floor" }],
      },
    });
    expect(draft?.["operator"]).not.toHaveProperty("email");
    // Charge points in the order of their EVSE ids, else their keys.
    expect(plugs(draft).map(([, p]) => (p as { standard: string }).standard)).toEqual([
      "IEC_60309_2_single_16",
      "UNKNOWN",
      "IEC_60309_2_three_32",
    ]);
    const evses = components(draft).filter((c) => c.kind === "evse") as (Component & {
      physicalReference?: string;
    })[];
    expect(evses.map((e) => [e.details["evseId"], e.physicalReference])).toEqual([
      [undefined, "Bay 4"],
      [undefined, undefined],
      ["LU*ABC*E1", undefined],
    ]);
    // Users write the reference: the EVSE id is Open Charge Map's claim, not the operator's.
    expect((evses[2] as { externalIds?: unknown }).externalIds).toEqual([
      { scheme: "emi3:evse", id: "LUABCE1", authority: "ocm" },
    ]);
    // Unpublished listings are left out; a status or usage id Open Charge Map does not list is counted.
    const hidden = { ...poi, ID: 9, SubmissionStatus: { ID: 1, IsLive: false } };
    const odd = { ...poi, ID: 10, StatusType: { ID: 999 }, UsageType: { ID: 99 } };
    const more = parse(
      undefined,
      catalogFeed("ocm-charging"),
      Buffer.from(
        JSON.stringify([
          hidden,
          odd,
          { ...poi, ID: 11, AddressInfo: { ...address, Latitude: null } },
        ]),
      ),
    );
    expect(more.features.map((f) => f["id"])).toEqual(["oc:feature:ocm-charging:10"]);
    expect(drainSkipped("ocm-charging")).toEqual({ unknown_value: 2, no_geometry: 1 });
  });

  test("OCM: a POI on a cell's east or north edge belongs to the next cell; notice-required use is public", () => {
    const [neudorf, gric] = granted();
    neudorf!.AddressInfo["Longitude"] = 6.25;
    gric!.AddressInfo["Latitude"] = 49.5;
    gric!.AddressInfo["Longitude"] = 6.0;
    gric!["UsageType"] = {
      ...(gric!["UsageType"] as object),
      ID: 7,
      Title: "Public - Notice Required",
    };
    const boundary = {
      ...gric,
      ID: 777,
      AddressInfo: { ...gric!.AddressInfo, Latitude: 49.75, Longitude: 6.1 },
    };
    const body = Buffer.from(JSON.stringify([neudorf, gric, boundary]));
    const luxembourg: Cell = { id: "0.25/24/198", west: 6, south: 49.5, east: 6.25, north: 49.75 };
    const out = parse(luxembourg, catalogFeed("ocm-charging"), body);
    // The west and south edges are the cell's own.
    expect(out.features.map((f) => f["id"])).toEqual(["oc:feature:ocm-charging:77677"]);
    expect(out.features[0]?.["access"]).toEqual({ audience: "public", payment: ["membership"] });
    const east: Cell = { id: "0.25/25/198", west: 6.25, south: 49.5, east: 6.5, north: 49.75 };
    expect(parse(east, catalogFeed("ocm-charging"), body).features.map((f) => f["id"])).toEqual([
      "oc:feature:ocm-charging:32021",
    ]);
    const north: Cell = { id: "0.25/24/199", west: 6, south: 49.75, east: 6.25, north: 50 };
    expect(parse(north, catalogFeed("ocm-charging"), body).features.map((f) => f["id"])).toEqual([
      "oc:feature:ocm-charging:777",
    ]);
  });
});
