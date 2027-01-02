import {
  drainSkipped,
  type EgressRecord,
  type FeedPayloads,
  isPublicRecord,
  type ParseOutput,
  type RecordDraft,
} from "@openconditions/ingest-framework";
import { describe, expect, test } from "vitest";
import type { ChargingCatalogFeed } from "../feed-schema.js";
import { expectBoundedParse } from "./helpers/bounded-dist.js";
import { catalogFeed, ocpiFixture, parseContext } from "./helpers/charging-feed.js";
import { components } from "./helpers/components.js";
import { chargingReaders } from "./helpers/readers.js";
import { sealFailures } from "./helpers/seal.js";
import { byReadingId, fullAndStatus } from "./helpers/status-only.js";

const FETCHED = "2026-10-06T03:00:00Z";

function parse(feed: ChargingCatalogFeed, payloads: FeedPayloads, cadenceSec = 300): ParseOutput {
  const out = chargingReaders["ocpi"]!.parse(feed, payloads, parseContext(FETCHED, cadenceSec));
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

const byId = (records: RecordDraft[], id: string) => records.find((r) => r["id"] === id);
const readingsOf = (out: ParseOutput, featureId: string) =>
  out.observations.filter((o) => (o["subject"] as { featureId: string }).featureId === featureId);
const keyed = (out: ParseOutput, featureId: string) =>
  readingsOf(out, featureId).map((o) => [
    (o["subject"] as { componentKey: string }).componentKey,
    (o["result"] as { value: string }).value,
  ]);
const json = (name: string) => JSON.parse(ocpiFixture(name).toString("utf8"));

const ocpdbPayloads = (): FeedPayloads => ({
  main: [ocpiFixture("ocpdb-locations.json")],
  tariffs: [ocpiFixture("ocpdb-tariffs.json")],
  associations: [ocpiFixture("ocpdb-associations.json")],
  sources: [ocpiFixture("ocpdb-sources.json")],
});
const ocpdb = () => parse(catalogFeed("de-bw-mobidata-charging"), ocpdbPayloads());

function ocpdbOverrides() {
  // OCPDB's `evses` endpoint: bare EVSEs, polled more often than the locations.
  const evses = {
    items: [
      // A register row the role now reports live.
      { uid: "259994189", status: "CHARGING", status_last_updated: "2026-10-06T02:50:00Z" },
      // One point of 308745 taken away: its connector and its tariff go with it.
      { uid: "262347507", status: "REMOVED", last_updated: "2026-10-06T02:40:00Z" },
      // Every point of 308744 taken away: the location goes.
      ...["262347500", "262347501", "262347502", "262347503"].map((uid) => ({
        uid,
        status: "REMOVED",
      })),
      // No EVSE of the locations has this uid.
      { uid: "999", status: "AVAILABLE" },
    ],
  };
  return Buffer.from(JSON.stringify(evses));
}

function lithuanianTwins(uids: "suffix" | "repeat") {
  const body = json("lt-locations.json") as { data: Record<string, unknown>[] };
  const loc258 = body.data.find((l) => l["id"] === 258)!;
  // A second location per charger 5 m north, as Lithuania lists them.
  const twin = {
    ...structuredClone(loc258),
    id: 1258,
    coordinates: { latitude: "54.6746020", longitude: "25.2243550" },
    evses: (loc258["evses"] as Record<string, unknown>[]).map((e) => ({
      ...e,
      uid: uids === "suffix" ? `${String(e["uid"])}0` : e["uid"],
      evse_id: undefined,
    })),
  };
  body.data.push(twin);
  return Buffer.from(JSON.stringify(body));
}

function ndwTariffAndLocation() {
  const tariffs = json("ndw-tariffs.json") as Record<string, unknown>[];
  const base = tariffs.find((t) => t["id"] === "A0")!;
  const locations = json("ndw-locations.json") as Record<string, unknown>[];
  const qwc = structuredClone(locations.find((l) => l["party_id"] === "QWC")!) as {
    evses: { connectors: { tariff_ids: string[] }[] }[];
    coordinates: { latitude: string; longitude: string };
  } & Record<string, unknown>;
  return { base, qwc };
}

describe("ocpi", () => {
  test("OCPDB: a relayed register charge point has no reading and credits its upstream", () => {
    const out = ocpdb();
    const site = byId(out.features, "oc:feature:de-bw-mobidata-charging:72555");
    expect(site).toMatchObject({
      lifecycle: "operational",
      // One row per upstream source of a site: the source qualifies the id.
      // The register's own device id is the one BNetzA's feed carries too.
      externalIds: [
        { scheme: "provider", id: "72555", authority: "de-bw-mobidata-charging/bnetza_api" },
        { scheme: "bnetza", id: "1002913" },
      ],
      provenance: {
        sourceFormat: "ocpi",
        upstream: [{ publisher: "Bundesnetzagentur", recordId: "1002913", license: "CC-BY-4.0" }],
      },
      location: { address: { street: "Viktoriastr. 5", city: "Lünen", country: "DE" } },
      openingHours: { osm: "24/7", twentyFourSeven: true },
    });
    expect(components(site).filter((c) => c.kind === "evse")).toHaveLength(2);
    // `STATIC` marks the register's rows: no live state, so no reading.
    expect(readingsOf(out, "oc:feature:de-bw-mobidata-charging:72555")).toEqual([]);
    // A source with a contributor is credited by it.
    expect(byId(out.features, "oc:feature:de-bw-mobidata-charging:308744")).toMatchObject({
      externalIds: [{ authority: "de-bw-mobidata-charging/datex2_enbw" }],
      provenance: { upstream: [{ publisher: "EnBW AG", license: "CC-BY-4.0" }] },
    });
    // A live row's state is read as of its status_last_updated, and holds
    // while the feed polls: it states no validity of its own.
    const live = readingsOf(out, "oc:feature:de-bw-mobidata-charging:308744");
    const reading = live.find(
      (o) => (o["subject"] as { componentKey: string }).componentKey === "262347503",
    );
    expect(reading).toMatchObject({
      result: { type: "category", value: "available", vocabulary: "evse_status" },
      phenomenonTime: { instant: "2026-10-05T16:49:24Z" },
    });
    expect(reading).not.toHaveProperty("validUntil");
  });

  test.each(["CC BY 4.0", "ODbL-1.0"])(
    "captures %s upstream for full and status-only readings",
    (license) => {
      const payloads = { ...ocpdbPayloads() };
      const sources = JSON.parse(ocpiFixture("ocpdb-sources.json").toString("utf8"));
      for (const source of sources.items)
        if (source.uid === "datex2_enbw")
          Object.assign(source, { attribution_license: license, attribution_url: null });
      payloads["sources"] = [Buffer.from(JSON.stringify(sources))];
      const feed = catalogFeed("de-bw-mobidata-charging");
      const full = parse(feed, payloads);
      const feature = byId(full.features, "oc:feature:de-bw-mobidata-charging:308744")!;
      const statuses = chargingReaders["ocpi"]!.parseStatus!(
        feed,
        {
          status: [
            Buffer.from(
              JSON.stringify({
                items: [{ uid: "262347503", status: "CHARGING", last_updated: FETCHED }],
              }),
            ),
          ],
        },
        parseContext(FETCHED),
        full.statusIndex!,
      );
      for (const out of [full, statuses]) {
        const readings = readingsOf(out as ParseOutput, feature["id"] as string);
        expect(readings.length).toBeGreaterThan(0);
        for (const reading of readings) {
          expect((reading["provenance"] as Record<string, unknown>)["upstream"]).toEqual(
            (feature["provenance"] as Record<string, unknown>)["upstream"],
          );
          expect(isPublicRecord(reading as unknown as EgressRecord)).toBe(license !== "ODbL-1.0");
        }
      }
    },
  );

  test("OCPDB: every source MobiData BW lists is kept, under its own licence where it names one", () => {
    const feed = catalogFeed("de-bw-mobidata-charging");
    const sources = JSON.parse(ocpiFixture("ocpdb-sources.json").toString("utf8")).items as {
      uid: string;
    }[];
    const page = JSON.parse(ocpiFixture("ocpdb-locations.json").toString("utf8"));
    // One site of each, apart from each other.
    const items = sources.map(({ uid }, i) => ({
      ...page.items[0],
      id: uid,
      source: uid,
      coordinates: { latitude: String(48 + i), longitude: "9.6" },
    }));
    drainSkipped(feed.id);
    const out = parse(feed, {
      main: [Buffer.from(JSON.stringify({ ...page, items }))],
      sources: [ocpiFixture("ocpdb-sources.json")],
    });
    const licenses = Object.fromEntries(
      out.features.map((f) => [
        String(f["id"]).split(":").at(-1),
        (f["provenance"] as { upstream: { license?: string }[] }).upstream[0]?.license,
      ]),
    );
    const under = (license: string | undefined, uids: string[]) =>
      Object.fromEntries(uids.map((uid) => [uid, license]));
    expect(licenses).toEqual({
      ...under("CC-BY-4.0", ["bnetza_api", "datex2_ecomovement", "datex2_enbw"]),
      ...under("CC0-1.0", [
        "datex2_chargecloud",
        "datex2_e_clearing_net",
        "datex2_ewe",
        "datex2_inergia",
        "datex2_smatrics",
        "datex2_taubert",
        "datex2_tesla",
        "datex2_wirelane",
      ]),
      ...under(undefined, [
        "datex2_eulektro",
        "datex2_midorion",
        "eaaze_pbw",
        "heilbronn_neckarbogen",
        "ochp_albwerk",
        // Its records are kept out by the address the feed asks.
        "opendata_swiss",
      ]),
    });
    expect(out.unlicensed).toEqual({ sources: [], sites: [] });
    expect(out.publication).toBeUndefined();
    expect(drainSkipped(feed.id)).not.toHaveProperty("unlicensed");
  });

  test("OCPDB: a location or tariff that names no source, or one listed without a licence field, is left out", () => {
    const feed = catalogFeed("de-bw-mobidata-charging");
    const edited = (role: string, name: string, edit: (item: Record<string, unknown>) => void) => {
      const document = JSON.parse(ocpiFixture(name).toString("utf8"));
      for (const item of document.items) edit(item);
      return { ...ocpdbPayloads(), [role]: [Buffer.from(JSON.stringify(document))] };
    };
    const read = (payloads: ReturnType<typeof ocpdbPayloads>) => {
      drainSkipped(feed.id);
      const out = parse(feed, payloads);
      return { out, unlicensed: drainSkipped(feed.id)?.unlicensed };
    };
    const whole = read(ocpdbPayloads());
    expect(whole.unlicensed).toBeUndefined();

    const nameless = read(edited("main", "ocpdb-locations.json", (loc) => delete loc["source"]));
    expect(nameless.out.features).toEqual([]);
    expect(nameless.out.observations).toEqual([]);
    expect(nameless.unlicensed).toBe(whole.out.features.length);
    expect(nameless.out.unlicensed?.sources).toMatchObject([{ license: "not in the source list" }]);
    expect(nameless.out.publication?.stated?.unlicensed).toHaveLength(whole.out.features.length);

    expect(whole.out.offers.length).toBeGreaterThan(0);
    const unpriced = read(edited("tariffs", "ocpdb-tariffs.json", (t) => delete t["source"]));
    expect(unpriced.out.features).toHaveLength(whole.out.features.length);
    expect(unpriced.out.offers).toEqual([]);

    const unstated = read(
      edited("sources", "ocpdb-sources.json", (source) => {
        if (source["uid"] === "datex2_enbw") delete source["attribution_license"];
      }),
    );
    expect(unstated.out.features).toHaveLength(1);
    // Its page alone may be any address the source is to be credited with.
    expect(unstated.out.unlicensed?.sources).toEqual([
      { source: "EnBW Datex II", license: "http://dcat-ap.de/def/licenses/cc-by/4.0" },
    ]);
    expect(unstated.out.publication?.stated?.unlicensed).toHaveLength(2);
  });

  test("OCPDB: a source under a licence that does not let its records pass on gives none", () => {
    const feed = catalogFeed("de-bw-mobidata-charging");
    const given = (attribution_license: string) => {
      const sources = JSON.parse(ocpiFixture("ocpdb-sources.json").toString("utf8"));
      for (const source of sources.items)
        if (source.uid === "datex2_enbw")
          Object.assign(source, { attribution_license, attribution_url: null });
      drainSkipped(feed.id);
      return parse(feed, {
        ...ocpdbPayloads(),
        sources: [Buffer.from(JSON.stringify(sources))],
      });
    };
    const out = given("cc-by-nc/4.0");
    // The register's site stands, EnBW's two and their readings and prices do not.
    expect(out.features.map((f) => f["id"])).toEqual(["oc:feature:de-bw-mobidata-charging:72555"]);
    expect([...out.observations, ...out.offers]).toEqual([]);
    expect(drainSkipped(feed.id)).toMatchObject({ unlicensed: 2 });
    const sites = [308744, 308745].map((id) => `oc:feature:de-bw-mobidata-charging:${id}`);
    expect(out.unlicensed).toEqual({
      sources: [{ source: "EnBW Datex II", license: "cc-by-nc/4.0" }],
      sites,
    });
    // Known to keep them from others: what is stored of the sites ends.
    expect(out.publication).toBeUndefined();
    // A text nobody knows publishes nothing either, and lets what is stored stay a while.
    const unread = given("EnBW-Lizenz 5.0");
    expect(unread.features).toHaveLength(1);
    expect(unread.publication?.stated).toEqual({
      idPrefixes: ["oc:feature:de-bw-mobidata-charging:"],
      unlicensed: sites,
      graceSec: 14 * 86_400,
    });
    drainSkipped(feed.id);
  });

  test("OCPDB: a record of a source that is not in the list is left out until the list names it", () => {
    const feed = catalogFeed("de-bw-mobidata-charging");
    const { items } = JSON.parse(ocpiFixture("ocpdb-sources.json").toString("utf8")) as {
      items: { uid: string }[];
    };
    const listing = (sources: object[]) => {
      drainSkipped(feed.id);
      const payloads = { ...ocpdbPayloads(), sources: [Buffer.from(JSON.stringify(sources))] };
      return parse(feed, payloads);
    };
    const out = listing(items.filter(({ uid }) => uid !== "datex2_enbw"));
    expect(out.features.map((f) => f["id"])).toEqual(["oc:feature:de-bw-mobidata-charging:72555"]);
    expect([...out.observations, ...out.offers]).toEqual([]);
    expect(drainSkipped(feed.id)).toMatchObject({ unlicensed: 2 });
    const sites = [308744, 308745].map((id) => `oc:feature:de-bw-mobidata-charging:${id}`);
    expect(out.unlicensed).toEqual({
      sources: [{ source: "datex2_enbw", license: "not in the source list" }],
      sites,
    });
    // What is stored of it may stay: the next list may name it again.
    expect(out.publication?.stated?.unlicensed).toEqual(sites);
    expect(listing(items).features).toHaveLength(3);
    expect(drainSkipped(feed.id)).not.toHaveProperty("unlicensed");
  });

  test("OCPDB: without any list of sources nothing is published, for they have licences of their own", () => {
    const feed = catalogFeed("de-bw-mobidata-charging");
    const { sources: _, ...payloads } = ocpdbPayloads();
    const empty = [Buffer.from(JSON.stringify({ items: [], total_count: 0 }))];
    for (const given of [payloads, { ...payloads, sources: [] }, { ...payloads, sources: empty }])
      expect(() => parse(feed, given)).toThrow("without the list of their sources");
    // A feed that names no such list publishes under its own licence.
    const ndw = parse(catalogFeed("nl-ndw-charging"), {
      main: [ocpiFixture("ndw-locations.json")],
    });
    expect(ndw.features.length).toBeGreaterThan(0);
    expect(ndw.unlicensed).toBeUndefined();
  });

  test("OCPDB: tariff associations put the tariff offer ids on the right connectors", () => {
    const out = ocpdb();
    const site = byId(out.features, "oc:feature:de-bw-mobidata-charging:308745");
    const refs = Object.fromEntries(
      components(site)
        .filter((c) => c.kind === "connector")
        .map((c) => [c.key, c.details["tariffRefs"]]),
    );
    const flat = "oc:offer:de-bw-mobidata-charging:308745:138586";
    const ac = "oc:offer:de-bw-mobidata-charging:308745:138587";
    expect(refs).toEqual({
      "262347504/263132796": [flat],
      "262347505/263132797": [flat],
      "262347508/263132800": [flat],
      "262347507/263132799": [ac],
      "262347506/263132798": [flat],
    });
    const offers = out.offers.filter(
      (o) => (o["subject"] as { id: string }).id === "oc:feature:de-bw-mobidata-charging:308745",
    );
    expect(offers.map((o) => o["id"]).sort()).toEqual([flat, ac]);
    expect(byId(out.offers, flat)).toMatchObject({
      kind: "energy_tariff",
      tariffType: "ad_hoc",
      priceIncludesVat: false,
      provenance: { upstream: [{ publisher: "EnBW AG", license: "CC-BY-4.0" }] },
    });
    // The connectors' own tariff ids are upstream hashes that name no tariff.
    expect(JSON.stringify(out)).not.toContain("9f1fe2bb765152389c487ad0c5c33d67");
    // The register's site has no association, so no offer.
    expect(out.offers.filter((o) => String(o["id"]).includes(":72555:"))).toEqual([]);
  });

  test("OCPDB: the status role overrides the locations' own states by uid", () => {
    const out = parse(catalogFeed("de-bw-mobidata-charging"), {
      ...ocpdbPayloads(),
      status: [ocpdbOverrides()],
    });
    expect(keyed(out, "oc:feature:de-bw-mobidata-charging:72555")).toEqual([
      ["259994189", "charging"],
    ]);
    expect(byId(out.features, "oc:feature:de-bw-mobidata-charging:308744")).toBeUndefined();
    expect(readingsOf(out, "oc:feature:de-bw-mobidata-charging:308744")).toEqual([]);
    const site = byId(out.features, "oc:feature:de-bw-mobidata-charging:308745");
    expect(components(site).map((c) => c.key)).not.toContain("262347507");
    expect(keyed(out, "oc:feature:de-bw-mobidata-charging:308745").map(([key]) => key)).toEqual([
      "262347504",
      "262347505",
      "262347508",
      "262347506",
    ]);
    expect(out.offers.map((o) => o["id"])).not.toContain(
      "oc:offer:de-bw-mobidata-charging:308745:138587",
    );
    expect(JSON.stringify(out)).not.toContain('"999"');
  });

  test("NDW: a publish:false location is not emitted; a tariff id used by two parties gives two offers", () => {
    const locations = json("ndw-locations.json") as Record<string, unknown>[];
    const qwc = locations.find((l) => l["party_id"] === "QWC")!;
    // A location of CKE naming its own tariff `238`.
    const cke = { ...qwc, party_id: "CKE", id: "cke-1" };
    const out = parse(catalogFeed("nl-ndw-charging"), {
      main: [Buffer.from(JSON.stringify([...locations, cke]))],
      tariffs: [ocpiFixture("ndw-tariffs.json")],
    });
    expect(JSON.stringify(out.features)).not.toContain("TEU_04554");
    const qwcOffer = byId(out.offers, `oc:offer:nl-ndw-charging:NL*QWC*${qwc["id"]}:238`);
    const ckeOffer = byId(out.offers, "oc:offer:nl-ndw-charging:NL*CKE*cke-1:238");
    // Each party's own tariff 238: QWC charges 0.48 €/kWh, CKE 0.47.
    const energy = (offer: RecordDraft | undefined) =>
      (
        (offer?.["elements"] ?? []) as {
          components: { type: string; price: { amount: string } }[];
        }[]
      )
        .flatMap((e) => e.components)
        .find((c) => c.type === "energy")?.price.amount;
    expect(energy(qwcOffer)).toBe("0.48");
    expect(energy(ckeOffer)).toBe("0.47");
  });

  test("NDW: a connector without power gets V×A×phases", () => {
    const out = parse(catalogFeed("nl-ndw-charging"), {
      main: [ocpiFixture("ndw-locations.json")],
      tariffs: [ocpiFixture("ndw-tariffs.json")],
    });
    const site = byId(out.features, "oc:feature:nl-ndw-charging:NL*PFG*12084");
    expect(components(site).find((c) => c.kind === "connector")?.details).toMatchObject({
      standard: "IEC_62196_T2_COMBO",
      powerType: "DC",
      current: "dc",
      maxVoltage: 500,
      maxAmperage: 120,
      maxPowerKw: 60,
    });
    // `NL.SPI.ECO00317*1` is no eMI3 id: no `emi3:evse`, the uid is the key.
    const evse = components(site).find((c) => c.kind === "evse")!;
    expect(evse.key).toBe("NL.SPI.ECO00317*1");
    expect(evse.externalIds).toBeUndefined();
    // Two EVSEs with connector "1" and "2" each: four distinct components,
    // every reading on its own EVSE.
    const efl = byId(out.features, "oc:feature:nl-ndw-charging:NL*EFL*632b114cad9f2673374358a1");
    expect(components(efl).map((c) => c.key)).toEqual([
      "632b10529d3c68570ab72a6c",
      "632b10529d3c68570ab72a6c/1",
      "632b10529d3c68d523b72a6d",
      "632b10529d3c68d523b72a6d/2",
    ]);
    expect(keyed(out, efl!["id"] as string)).toEqual([
      ["632b10529d3c68570ab72a6c", "out_of_order"],
      ["632b10529d3c68d523b72a6d", "charging"],
    ]);
  });

  test("Lithuania: inline statuses read as of their Vilnius time; one last changed over 30 days back is none", () => {
    const body = json("lt-locations.json") as { data: Record<string, unknown>[] };
    // Location 258's second EVSE last changed on 2026-09-05 at 03:00, Vilnius
    // summer time: 31 days before the fetch.
    const loc258 = body.data.find((l) => l["id"] === 258)!;
    const [first, second] = loc258["evses"] as Record<string, unknown>[];
    loc258["evses"] = [first, { ...second, last_updated: "2026-09-05T03:00:00" }];
    const out = parse(catalogFeed("lt-vialietuva-charging"), {
      main: [Buffer.from(JSON.stringify(body))],
      tariffs: [ocpiFixture("lt-tariffs.json")],
    });
    const readings = readingsOf(out, "oc:feature:lt-vialietuva-charging:LT*IBG*278");
    expect(
      readings.map((o) => [
        (o["subject"] as { componentKey: string }).componentKey,
        o["phenomenonTime"],
      ]),
    ).toEqual([
      // 02:54:07 in Vilnius summer time.
      ["26897", { instant: "2026-10-05T23:54:07Z" }],
      ["26901", { instant: "2026-10-05T23:54:07Z" }],
    ]);
    expect(keyed(out, "oc:feature:lt-vialietuva-charging:LT*IBG*258")).toEqual([
      ["535", "available"],
    ]);
    // Location 440 is IGN's, its tariff 4 is IKR's; the id is unique, so it applies.
    const ign = byId(out.features, "oc:feature:lt-vialietuva-charging:LT*IGN*440");
    expect(components(ign).find((c) => c.kind === "connector")?.details["tariffRefs"]).toEqual([
      "oc:offer:lt-vialietuva-charging:LT*IGN*440:4",
    ]);
    // AC connectors are written `AC_1_PHASE` at 22 000 W: the published power stands.
    expect(components(ign).find((c) => c.kind === "connector")?.details).toMatchObject({
      powerType: "AC_1_PHASE",
      maxPowerKw: 22,
    });
  });

  test("one operator's locations within 15 m are one site, with their readings and tariffs", () => {
    const out = parse(catalogFeed("lt-vialietuva-charging"), {
      main: [lithuanianTwins("suffix")],
      tariffs: [ocpiFixture("lt-tariffs.json")],
    });
    expect(byId(out.features, "oc:feature:lt-vialietuva-charging:LT*IBG*1258")).toBeUndefined();
    const site = byId(out.features, "oc:feature:lt-vialietuva-charging:LT*IBG*258");
    expect(site?.["externalIds"]).toEqual([
      { scheme: "provider", id: "LT*IBG*258", authority: "lt-vialietuva-charging" },
      { scheme: "provider", id: "LT*IBG*1258", authority: "lt-vialietuva-charging" },
    ]);
    expect(
      components(site)
        .filter((c) => c.kind === "evse")
        .map((c) => c.key),
    ).toEqual(["535", "12032", "5350", "120320"]);
    expect(keyed(out, "oc:feature:lt-vialietuva-charging:LT*IBG*258").map(([k]) => k)).toEqual([
      "535",
      "12032",
      "5350",
      "120320",
    ]);
    const moved = out.offers.filter((o) => String(o["id"]).includes("LT*IBG*1258"));
    expect(moved.map((o) => o["id"])).toEqual([
      "oc:offer:lt-vialietuva-charging:LT*IBG*1258:d37ff71c-0a3d-11f0-9a21-06a2d3719779",
    ]);
    expect(moved[0]!["subject"]).toEqual({
      class: "feature",
      id: "oc:feature:lt-vialietuva-charging:LT*IBG*258",
    });
  });

  test("OCPDB: the status role alone, through the full parse's index, gives the full parse's readings", () => {
    const { full, status } = fullAndStatus(
      "ocpi",
      catalogFeed("de-bw-mobidata-charging"),
      { ...ocpdbPayloads(), status: [ocpdbOverrides()] },
      parseContext(FETCHED),
    );
    expect(full.observations.length).toBeGreaterThan(0);
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));
    // The removed points left the snapshot's sites, and 999 was never in them.
    expect(status.rejected).toBe(6);
  });

  test("OCPDB: the changes since the status list stand over it, the latest last, in both parses", () => {
    const list = (items: object[]) => [Buffer.from(JSON.stringify({ items }))];
    const payloads = {
      ...ocpdbPayloads(),
      status: list([
        { uid: "259994189", status: "AVAILABLE", status_last_updated: "2026-10-06T02:30:00Z" },
      ]),
      changes: [
        ...list([
          { uid: "259994189", status: "CHARGING", status_last_updated: "2026-10-06T02:40:00Z" },
        ]),
        ...list([
          { uid: "259994189", status: "OUTOFORDER", status_last_updated: "2026-10-06T02:50:00Z" },
        ]),
      ],
    };
    const { full, status } = fullAndStatus(
      "ocpi",
      catalogFeed("de-bw-mobidata-charging"),
      payloads,
      parseContext(FETCHED),
    );
    expect(keyed(full, "oc:feature:de-bw-mobidata-charging:72555")).toEqual([
      ["259994189", "out_of_order"],
    ]);
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));
  });

  test("status alone reads a location's own state where the role names no EVSE, on the site it merged into", () => {
    const payloads = {
      main: [lithuanianTwins("repeat")],
      tariffs: [ocpiFixture("lt-tariffs.json")],
      status: [
        Buffer.from(
          JSON.stringify([{ uid: "535", status: "CHARGING", last_updated: "2026-10-06T05:40:00" }]),
        ),
      ],
    };
    const { full, status } = fullAndStatus(
      "ocpi",
      catalogFeed("lt-vialietuva-charging"),
      payloads,
      parseContext(FETCHED),
    );
    // The status of uid 535 reaches both locations' EVSEs; 12032 keeps its own state.
    expect(keyed(full, "oc:feature:lt-vialietuva-charging:LT*IBG*258")).toEqual([
      ["535", "charging"],
      ["LT*IBG*1258:535", "charging"],
      ["12032", "available"],
      ["LT*IBG*1258:12032", "available"],
    ]);
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));
    expect(status.rejected).toBe(0);
  });

  test("a tariff with a restriction it cannot read is no offer, no connector's ref and one malformed record", () => {
    drainSkipped("nl-ndw-charging");
    const { base, qwc } = ndwTariffAndLocation();
    qwc.evses[0]!.connectors[0]!.tariff_ids = ["ok", "odd"];
    const far = structuredClone(qwc);
    far["id"] = "far-1";
    far.coordinates = { latitude: "52.0", longitude: "5.0" };
    const odd = {
      ...base,
      party_id: "QWC",
      id: "odd",
      elements: [
        {
          price_components: [{ type: "ENERGY", price: 0.29 }],
          restrictions: { reservation: "BOOKING" },
        },
        { price_components: [{ type: "ENERGY", price: 0.59 }] },
      ],
    };
    const out = parse(catalogFeed("nl-ndw-charging"), {
      main: [Buffer.from(JSON.stringify([qwc, far]))],
      tariffs: [Buffer.from(JSON.stringify([{ ...base, party_id: "QWC", id: "ok" }, odd]))],
    });
    expect(out.offers.map((o) => o["id"])).toEqual([
      `oc:offer:nl-ndw-charging:NL*QWC*${qwc["id"]}:ok`,
      "oc:offer:nl-ndw-charging:NL*QWC*far-1:ok",
    ]);
    expect(out.features).toHaveLength(2);
    for (const site of out.features) {
      const refs = components(site).find((c) => c.kind === "connector")?.details["tariffRefs"];
      expect(refs).toEqual([`${String(site["id"]).replace("oc:feature:", "oc:offer:")}:ok`]);
    }
    // One tariff, named at two sites, is one record the parse could not use.
    expect(out.rejected).toBe(0);
    expect(drainSkipped("nl-ndw-charging")).toEqual({ malformed: 1 });
  });

  test("a register larger than the heap is read one record at a time", () => {
    const { base, qwc } = ndwTariffAndLocation();
    qwc.evses[0]!.connectors[0]!.tariff_ids = ["t-7"];
    // Unpublished locations and tariffs no site names, 3,000 of each with a 20 kB name: either outgrows 96 MB.
    expectBoundedParse(
      `
        import assert from "node:assert/strict";
        const { chargingReaders } = await import(process.argv[1]);
        const { base, qwc } = JSON.parse(process.argv[2]);
        const feed = { id: "nl-ndw-charging", format: "ocpi", region: "nl", attribution: "NDW", license: "CC0-1.0" };
        const name = "n".repeat(20_000);
        const list = (count, of) => {
          const chunks = [];
          for (let i = 0; i < count; i++) chunks.push(Buffer.from((i ? "," : "[") + JSON.stringify(of(i))));
          return Buffer.concat([...chunks, Buffer.from("]")]);
        };
        const sites = (count, tariffs) => {
          const main = list(count, (i) => ({ ...qwc, id: "l-" + i, publish: i === 0, name }));
          const priced = list(tariffs, (i) => ({ ...base, party_id: "QWC", id: "t-" + i, name }));
          const out = chargingReaders.ocpi.parse(
            feed, { main: [main], tariffs: [priced] }, { fetchedAt: "2026-10-06T03:00:00Z" },
          );
          assert.equal(out.features.length, 1);
          assert.equal(out.offers.length, 1);
        };
        sites(1, 8);
        console.log("control passed");
        sites(3_000, 3_000);
        console.log("decoded");
      `,
      JSON.stringify({ base, qwc }),
      15_000,
      "readers",
    );
  }, 20_000);

  test("the offers of many sites that name one large tariff share its texts", () => {
    const { base, qwc } = ndwTariffAndLocation();
    qwc.evses[0]!.connectors[0]!.tariff_ids = ["shared"];
    // A copy of the 64 kB text per site would hold 128 MB in a 96 MB heap.
    expectBoundedParse(
      `
        import assert from "node:assert/strict";
        const { chargingReaders } = await import(process.argv[1]);
        const { base, qwc } = JSON.parse(process.argv[2]);
        const feed = { id: "nl-ndw-charging", format: "ocpi", region: "nl", attribution: "NDW", license: "CC0-1.0" };
        const text = "t".repeat(64_000);
        const tariff = { ...base, party_id: "QWC", id: "shared", tariff_alt_text: [{ language: "en", text }] };
        const tariffs = [Buffer.from(JSON.stringify([tariff]))];
        const sites = (count) => {
          const main = Array.from({ length: count }, (_, i) => ({
            ...qwc, id: "l-" + i, coordinates: { latitude: 51 + i / 1000, longitude: 5 },
          }));
          const out = chargingReaders.ocpi.parse(
            feed, { main: [Buffer.from(JSON.stringify(main))], tariffs }, { fetchedAt: "2026-10-06T03:00:00Z" },
          );
          assert.equal(out.features.length, count);
          assert.equal(out.offers.length, count);
          assert.ok(out.offers.every((offer) => offer.altText[0].text === text));
        };
        sites(3);
        console.log("control passed");
        sites(2_000);
        console.log("decoded");
      `,
      JSON.stringify({ base, qwc }),
      15_000,
      "readers",
    );
  }, 20_000);

  test("two tariff ids of one site that reduce to the same offer key stay two offers", () => {
    const { base, qwc } = ndwTariffAndLocation();
    for (const ids of [["A/B", "A_B"], ["A_B", "A/B"], ["A_B"]]) {
      qwc.evses[0]!.connectors[0]!.tariff_ids = ids;
      const out = parse(catalogFeed("nl-ndw-charging"), {
        main: [Buffer.from(JSON.stringify([qwc]))],
        tariffs: [Buffer.from(JSON.stringify(ids.map((id) => ({ ...base, party_id: "QWC", id }))))],
      });
      const expected = ids.map(
        (id) => `oc:offer:nl-ndw-charging:NL*QWC*${qwc["id"]}:${encodeURIComponent(id)}`,
      );
      expect(out.offers.map((o) => o["id"])).toEqual(expected);
      expect(
        components(out.features[0]).find((c) => c.kind === "connector")?.details["tariffRefs"],
      ).toEqual(expected);
    }
  });
});
