import {
  __resetSkips,
  drainSkipped,
  type FeedPayloads,
  type ParseOutput,
  type StatusOutput,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { connectorsOf, evsesOf, siteFor } from "./helpers/components.js";
import { chargingReaders } from "./helpers/readers.js";
import { sealFailures } from "./helpers/seal.js";

const FETCHED = "2026-12-29T10:40:00Z";
const FEED = "ch-bfe-charging";
const LUKS_10 = "CH*SIN*68abf498-c16d-4215-bfe1-5570b1a7022c";
const LUKS_2 = "CH*SIN*8bf0f256-e9d4-475a-a646-b1f8c5fd6c50";
/** The uid both have an EVSE of. */
const SHARED = "6b6f95fd-18d3-47c8-a556-66f1e5f0d604";
const IONITY = "CH*IOY*249";
const ALPENLAND = "CH*SHE*430";
const FONTAINES = "CH*SUI*53543";

interface Location {
  id: string;
  party_id: string;
  evses: { uid: string; status: string; last_updated: string }[];
}
interface Status {
  party_id: string;
  location_id?: string;
  evse_uid: string;
  status: string;
  last_updated: string;
}
interface Tariff {
  id: string;
  party_id: string;
  tax_included?: string;
}

/** A role's fixture, `change` made to its records. */
function role<T>(
  name: string,
  change: (records: T[]) => T[] | undefined = () => undefined,
): Buffer {
  const envelope = JSON.parse(fixture(`ch-bfe-${name}.json`).toString("utf8")) as { data: T[] };
  const data = change(envelope.data) ?? envelope.data;
  return Buffer.from(JSON.stringify({ ...envelope, data }));
}

const payloads = (over: FeedPayloads = {}): FeedPayloads => ({
  main: [role("locations")],
  status: [role("status")],
  tariffs: [role("tariffs")],
  ...over,
});

const format = () => chargingReaders["ich-tanke-strom"]!;
const siteOf = siteFor(FEED);

function parse(over: FeedPayloads = {}, at = FETCHED): ParseOutput {
  const out = format().parse(catalogFeed(FEED), payloads(over), parseContext(at));
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

const parseStatus = (full: ParseOutput, status: FeedPayloads): StatusOutput =>
  format().parseStatus!(catalogFeed(FEED), status, parseContext(FETCHED), full.statusIndex!);

/** The state of each charge point of a site, and since when. */
const states = (out: Pick<ParseOutput, "observations">, id: string) =>
  Object.fromEntries(
    out.observations.flatMap((o) => {
      const subject = o["subject"] as { featureId: string; componentKey: string };
      const state = (o["result"] as { value: string }).value;
      const since = (o["phenomenonTime"] as { instant: string }).instant;
      return subject.featureId === `oc:feature:${FEED}:${id}`
        ? [[subject.componentKey, [state, since]]]
        : [];
    }),
  );

const evse = (locations: Location[], id: string, uid: string) =>
  locations.find((l) => l.id === id)!.evses.find((e) => e.uid === uid)!;

describe("ich-tanke-strom", () => {
  beforeEach(() => __resetSkips());

  test("every location with a charge point is a site named by its party and id", () => {
    const out = parse();
    // Not Poschiavo (CH*AVI*420719), which lists no charge point.
    expect(out.features.map((f) => f["id"]).sort()).toEqual(
      [LUKS_10, LUKS_2, IONITY, ALPENLAND, FONTAINES]
        .map((id) => `oc:feature:${FEED}:${id}`)
        .sort(),
    );
    expect(drainSkipped(FEED)).toEqual({});
  });

  test("a charge point the list calls removed stays out, even with a newer active status, until the list says otherwise", () => {
    expect(evsesOf(siteOf(parse(), LUKS_2)).map((c) => c.key)).toEqual([
      "e9e7edd6-ccfe-4797-a589-d597f311ce31",
    ]);
    const out = parse({
      main: [
        role<Location>("locations", (locations) => {
          evse(locations, "53543", "170787").status = "REMOVED";
        }),
      ],
    });
    // The list is of 3 November, the status of 26 December.
    expect(siteOf(out, FONTAINES)).toBeUndefined();
    expect(states(out, FONTAINES)).toEqual({});
    const status = { status: [role("status")] };
    expect(states(parseStatus(out, status), FONTAINES)).toEqual({});
    // Listed again, it is back with that status.
    expect(states(parse(), FONTAINES)).toEqual({
      "170787": ["available", "2026-12-26T13:24:17Z"],
    });
  });

  test("a location whose EVSEs are gone stands for another copy of it that nobody can read", () => {
    const out = parse({
      main: [
        role<Location>("locations", (locations) => {
          const gone = evse(locations, "53543", "170787");
          const at = locations.findIndex(({ evses }) => evses.includes(gone));
          const unread = { ...structuredClone(locations[at]!), coordinates: { form: null } };
          gone.status = "REMOVED";
          locations.push(unread as unknown as Location);
        }),
      ],
    });
    const { ids = [], settled } = out.unread ?? {};
    expect(ids).toHaveLength(1);
    expect(settled).not.toContain(ids[0]);
  });

  test.each([
    ["as listed", (records: Status[]) => records],
    ["the other way round", (records: Status[]) => [...records].reverse()],
  ])("two locations of one party share an EVSE uid, each its own status (%s)", (_, order) => {
    const out = parse({
      main: [
        role<Location>("locations", (locations) => {
          evse(locations, LUKS_2.slice(7), SHARED).status = "AVAILABLE";
        }),
      ],
      status: [
        role<Status>("status", (records) => {
          for (const s of records) {
            if (s.evse_uid === SHARED && s.location_id === LUKS_2.slice(7)) s.status = "CHARGING";
          }
          return order(records);
        }),
      ],
    });
    expect(states(out, LUKS_10)[SHARED]).toEqual(["available", "2026-12-28T02:29:21Z"]);
    expect(states(out, LUKS_2)[SHARED]).toEqual(["charging", "2026-12-09T14:33:01Z"]);
  });

  test("the status role stands over the older state in the location list", () => {
    const listed = (JSON.parse(role("locations").toString("utf8")) as { data: Location[] }).data;
    expect(evse(listed, "249", "CH*IOY*E213603").status).toBe("CHARGING");
    expect(states(parse(), IONITY)).toEqual({
      "CH*IOY*E213601": ["charging", "2026-12-29T10:14:30Z"],
      "CH*IOY*E213602": ["available", "2026-12-29T10:31:43Z"],
      "CH*IOY*E213603": ["available", "2026-12-29T10:37:02Z"],
      "CH*IOY*E213604": ["charging", "2026-12-29T10:15:01Z"],
      "CH*IOY*E213605": ["charging", "2026-12-29T10:08:33Z"],
      "CH*IOY*E213606": ["blocked", "2026-12-29T10:37:42Z"],
    });
  });

  test("a charge point without a status record keeps the listed state as of its own time, for 30 days", () => {
    const dated = { "1688": ["available", "2026-12-28T10:36:19Z"] };
    expect(states(parse(), ALPENLAND)).toEqual({
      ...dated,
      "1690": ["unknown", "2026-12-01T21:00:30Z"],
    });
    expect(states(parse({}, "2027-01-02T10:40:00Z"), ALPENLAND)).toEqual(dated);
  });

  test("without the status list no listed state is read, whatever changes came", () => {
    const planned = (locations: Location[]) => {
      evse(locations, "430", "1690").status = "PLANNED";
      return locations;
    };
    const main = [role<Location>("locations", planned)];
    const out = parse({ main, status: [] });
    expect(out.features).toHaveLength(5);
    expect(out.observations).toEqual([]);
    // Nor does their absence end the stored ones.
    expect(out.publication).toMatchObject({ featuresComplete: true, statesComplete: false });
    const point = evsesOf(siteOf(out, ALPENLAND)).find((c) => c.key === "1690");
    expect(point?.lifecycle).toBe("planned");

    const changes = [
      role<Status>("status", (records) => records.filter((s) => s.evse_uid === "CH*IOY*E213606")),
    ];
    const changed = parse({ status: [], changes });
    expect(changed.observations).toHaveLength(1);
    expect(states(changed, IONITY)).toEqual({
      "CH*IOY*E213606": ["blocked", "2026-12-29T10:37:42Z"],
    });
    expect(parse().publication).toBeUndefined();
  });

  test("the changes since the status list stand over it, the last answer over the ones before", () => {
    const changed = (status: string, last_updated: string) =>
      role<Status>("status", (records) =>
        records
          .filter((s) => s.evse_uid === "CH*IOY*E213601")
          .map((s) => ({ ...s, status, last_updated })),
      );
    const out = parse({
      changes: [
        changed("BLOCKED", "2026-12-29T10:38:00Z"),
        changed("AVAILABLE", "2026-12-29T10:39:00Z"),
      ],
    });
    expect(states(out, IONITY)["CH*IOY*E213601"]).toEqual(["available", "2026-12-29T10:39:00Z"]);
  });

  test("status alone reads what the full parse reads of the status role", () => {
    const full = parse();
    const status = parseStatus(full, { status: [role("status")] });
    for (const id of [LUKS_10, LUKS_2, IONITY, FONTAINES, ALPENLAND]) {
      expect(states(status, id)).toEqual(states(full, id));
      expect(Object.keys(states(status, id))).not.toEqual([]);
    }
  });

  test("a charge point gone from the status list falls back to the listed state, as in the full parse", () => {
    const status = [
      role<Status>("status", (records) => records.filter((s) => s.evse_uid !== "CH*IOY*E213603")),
    ];
    const listed = ["charging", "2026-12-16T21:00:42Z"];
    expect(states(parse({ status }), IONITY)["CH*IOY*E213603"]).toEqual(listed);
    expect(states(parseStatus(parse(), { status }), IONITY)["CH*IOY*E213603"]).toEqual(listed);
  });

  test("a poll of changes alone says nothing of the others, not even that the list's state is newer", () => {
    // The list dates 603's stale CHARGING after the status that replaced it.
    const full = parse({
      main: [
        role<Location>("locations", (locations) => {
          evse(locations, "249", "CH*IOY*E213603").last_updated = "2026-12-29T10:39:30Z";
        }),
      ],
    });
    expect(states(full, IONITY)["CH*IOY*E213603"]).toEqual(["available", "2026-12-29T10:37:02Z"]);
    const changes = parseStatus(full, {
      changes: [
        role<Status>("status", (records) => records.filter((s) => s.evse_uid === "CH*IOY*E213606")),
      ],
    });
    expect(changes.observations).toHaveLength(1);
    expect(states(changes, IONITY)).toEqual({
      "CH*IOY*E213606": ["blocked", "2026-12-29T10:37:42Z"],
    });
  });

  test("a status that does not name its location is malformed, not matched by uid", () => {
    const out = parse({
      status: [
        role<Status>("status", (records) =>
          records
            .filter((s) => s.evse_uid === "CH*IOY*E213603")
            .map(({ location_id: _location, ...s }) => s),
        ),
      ],
    });
    expect(states(out, IONITY)["CH*IOY*E213603"]).toEqual(["charging", "2026-12-16T21:00:42Z"]);
    expect(drainSkipped(FEED)).toEqual({ malformed: 1 });
  });

  test("the prices of a tariff, its hours and whether they include VAT, as published", () => {
    const out = parse();
    const offers = (id: string) =>
      out.offers.filter((o) => (o["subject"] as { id: string }).id === `oc:feature:${FEED}:${id}`);
    const adHoc = offers(IONITY).find((o) => o["tariffType"] === "ad_hoc");
    expect(adHoc).toMatchObject({
      currency: "CHF",
      priceIncludesVat: false,
      elements: [
        { components: [{ type: "energy", price: { amount: "0.8028" }, vatPct: 8.1 }] },
        {
          components: [{ type: "time", price: { amount: "5.16" }, vatPct: 8.1 }],
          restrictions: { startTime: "06:00", endTime: "22:00" },
        },
      ],
    });
    expect(offers(IONITY)).toHaveLength(2);
    // `N/A`: Shell does not say.
    expect(offers(ALPENLAND)).toHaveLength(1);
    expect(offers(ALPENLAND)[0]).not.toHaveProperty("priceIncludesVat");
  });

  test("a tariff that does not say whether its prices include tax is not said to exclude it", () => {
    const out = parse({
      tariffs: [
        role<Tariff>("tariffs", (tariffs) =>
          tariffs.map(({ tax_included: _tax, ...tariff }) => tariff),
        ),
      ],
    });
    expect(out.offers).toHaveLength(parse().offers.length);
    for (const offer of out.offers) expect(offer).not.toHaveProperty("priceIncludesVat");
    expect(drainSkipped(FEED)).toEqual({});
  });

  test("a tariff the API does not hold is no price, nor is another party's of the same id", () => {
    const refs = (out: ParseOutput, id: string, uid: string) =>
      connectorsOf(siteOf(out, id), uid).map((c) => c.details["tariffRefs"]);
    // Fontaines names 75115, which is not among the tariffs.
    expect(refs(parse(), FONTAINES, "170787")).toEqual([undefined]);
    const out = parse({
      tariffs: [
        role<Tariff>("tariffs", (tariffs) => [
          ...tariffs,
          { ...tariffs.find((t) => t.party_id === "SHE")!, id: "75115" },
        ]),
      ],
    });
    expect(refs(out, FONTAINES, "170787")).toEqual([undefined]);
    expect(refs(out, ALPENLAND, "1688").every((r) => (r as string[]).length === 1)).toBe(true);
    expect(out.offers).toHaveLength(parse().offers.length);
  });

  test("without the tariffs, the connectors still name theirs, for the stored offers to stand", () => {
    const out = parse({ tariffs: [] });
    expect(out.offersNamedOnly).toBe(true);
    expect(out.offers).toEqual([]);
    const [connector] = connectorsOf(siteOf(out, ALPENLAND), "1690");
    expect(connector?.details["tariffRefs"]).toHaveLength(1);
  });
});
