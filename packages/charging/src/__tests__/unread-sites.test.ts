import { __resetSkips, type FeedPayloads } from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, it } from "vitest";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { chargingReaders } from "./helpers/readers.js";

/**
 * A location nobody can read keeps the site it is stored under, and only that: its party is
 * part of the name. One that says it is gone keeps none.
 */
beforeEach(() => __resetSkips());

const form = (value: unknown) => ({ form: value });
const evse = (status: unknown, uid = "1") => ({
  uid,
  status,
  connectors: [{ id: "1", standard: "IEC_62196_T2", power_type: "AC_3_PHASE" }],
});
const location = (id: string, more: object = {}) => ({
  country_code: "NL",
  party_id: "ABC",
  id,
  publish: true,
  coordinates: { latitude: "52.37", longitude: "4.89" },
  time_zone: "Europe/Amsterdam",
  evses: [evse("AVAILABLE")],
  ...more,
});
const NOWHERE = { coordinates: form("52.37") };
const WITHOUT_PARTY = { country_code: undefined, party_id: undefined };

function read(format: string, id: string, payloads: FeedPayloads) {
  const feed = catalogFeed(id);
  const out = chargingReaders[format]!.parse(feed, payloads, parseContext("2026-10-06T03:00:00Z"));
  const local = (ids: readonly string[] = []) =>
    ids.map((one) => one.slice(`oc:feature:${feed.id}:`.length));
  return {
    drafted: local(out.features.map((f) => String(f["id"]))),
    ids: local(out.unread?.ids),
    unnamed: out.unread?.unnamed ?? 0,
    settled: local(out.unread?.settled),
  };
}
const ocpi = (...locations: object[]) =>
  read("ocpi", "nl-ndw-charging", { main: [Buffer.from(JSON.stringify({ data: locations }))] });

describe("an OCPI location that cannot be read", () => {
  it("is named by its party and its id", () => {
    expect(ocpi(location("L")).drafted).toEqual(["NL*ABC*L"]);
    expect(ocpi(location("L", NOWHERE))).toMatchObject({ ids: ["NL*ABC*L"], unnamed: 0 });
    expect(ocpi(location("L", { ...NOWHERE, party_id: 7 })).ids).toEqual(["NL*7*L"]);
  });

  it("is named by its id in a list whose locations have no party", () => {
    const others = location("M", WITHOUT_PARTY);
    expect(ocpi(others, location("L", { ...NOWHERE, ...WITHOUT_PARTY }))).toMatchObject({
      drafted: ["M"],
      ids: ["L"],
      unnamed: 0,
    });
  });

  it("does not say which it is without a party that can be read", () => {
    for (const party of [{ party_id: form("ABC") }, { country_code: ["NL"] }])
      expect(ocpi(location("L", { ...NOWHERE, ...party }))).toMatchObject({ ids: [], unnamed: 1 });
    // The others of the list have theirs, whether they come before it or after.
    const lacking = location("L", { ...NOWHERE, party_id: undefined });
    for (const list of [
      [location("M"), lacking],
      [lacking, location("M")],
    ])
      expect(ocpi(...list)).toMatchObject({ drafted: ["NL*ABC*M"], ids: [], unnamed: 1 });
  });
});

describe("a charging site that is gone", () => {
  const lost = location("X", { id: undefined });

  it.each<[string, object]>([
    ["is not to be published", { publish: false }],
    ["has no charge point left", { evses: [evse("REMOVED"), evse("removed", "2")] }],
  ])("ends where its location %s, readable or not", (_, gone) => {
    expect(ocpi(location("L", gone), lost).settled).toEqual(["NL*ABC*L"]);
    expect(ocpi(location("L", { ...gone, ...NOWHERE }))).toMatchObject({
      ids: [],
      unnamed: 0,
      settled: ["NL*ABC*L"],
    });
  });

  it.each<[string, object]>([
    ["whether it is to be published", { publish: form(false) }],
    ["what became of a charge point", { evses: [evse("REMOVED"), evse(form("REMOVED"), "2")] }],
  ])("is still listed where nobody can read %s", (_, more) => {
    expect(ocpi(location("L", { ...more, ...NOWHERE }))).toMatchObject({
      ids: ["NL*ABC*L"],
      settled: [],
    });
  });

  it("stands for another copy of its location that nobody can read", () => {
    const unread = location("L", NOWHERE);
    for (const gone of [
      { publish: false },
      { publish: false, ...NOWHERE },
      { evses: [evse("REMOVED")] },
    ])
      for (const list of [
        [location("L", gone), unread],
        [unread, location("L", gone)],
      ])
        expect(ocpi(...list)).toMatchObject({ ids: ["NL*ABC*L"], settled: [] });
  });

  it("ends in the Greek register as well", () => {
    const list = JSON.parse(fixture("gr-myfah-static.json").toString("utf8"));
    const [first, second] = list.Locations;
    Object.assign(first, { publish: false });
    Object.assign(second, { publish: false, coordinates: null });
    const { ids, settled } = read("myfah", "gr-myfah-charging", {
      main: [Buffer.from(JSON.stringify(list))],
      status: [fixture("gr-myfah-dynamic.json")],
    });
    const named = [first, second].map((l) => `${l.country_code}*${l.party_id}*${l.id}`);
    expect(settled).toEqual(expect.arrayContaining(named));
    expect(ids).toEqual([]);
  });
});
