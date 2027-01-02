import {
  __resetSkips,
  drainSkipped,
  drainUnread,
  type FeedPayloads,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, it } from "vitest";
import { capOutput } from "../cap/accounting.js";
import type { CapAlert, CapInfo } from "../cap/types.js";
import type { HazardsCatalogFeed } from "../feed-schema.js";
import {
  dwdFeed,
  eonetFeed,
  gdacsFeed,
  parseContext,
  usgsFeed,
  wfigsFeed,
} from "./helpers/hazards-feed.js";
import { hazardsReaders } from "./helpers/readers.js";

/**
 * The publisher's own word that something is over outweighs whatever else of the entry cannot
 * be read, and an entry that says no such thing keeps what it is stored under.
 */
beforeEach(() => __resetSkips());

const AT = "2026-10-08T21:10:00Z";
const IRWIN = "C2664A2A-3464-4719-BA12-2AB8224829A4";
const form = (value: unknown) => ({ form: value });

function read(format: string, feed: HazardsCatalogFeed, payloads: FeedPayloads) {
  const out = hazardsReaders[format]!.parse(feed, payloads, parseContext(AT, 300));
  const local = (ids: readonly string[] = []) =>
    ids.map((id) => id.slice(`oc:situation:${feed.id}:`.length));
  const { unread } = out;
  return {
    drafted: local(out.situations.map((s) => String(s["id"]))),
    ids: local(unread?.ids),
    settled: local(unread?.settled),
    skipped: drainSkipped(feed.id),
  };
}
const features = (properties: object, more: object = {}) => [
  Buffer.from(
    JSON.stringify({
      type: "FeatureCollection",
      features: [{ type: "Feature", geometry: null, properties, ...more }],
    }),
  ),
];
const fire = (properties: object) =>
  read("wfigs", wfigsFeed(), {
    incidents: features({ IrwinID: `{${IRWIN}}`, IncidentName: "Newman", ...properties }),
  });
const quake = (properties: object) =>
  read("usgs", usgsFeed(), {
    recent: features({ ids: ",us1,ak1,", time: 1_791_000_000_000, ...properties }, { id: "us1" }),
  });
const eonet = (more: object) =>
  read("eonet", eonetFeed(), {
    open: [
      Buffer.from(
        JSON.stringify({
          events: [
            { id: "E1", categories: [{ id: "volcanoes" }], sources: [], geometry: [], ...more },
          ],
        }),
      ),
    ],
  });
const gdacs = (isCurrent: string) =>
  read("gdacs", gdacsFeed(), {
    events: [
      Buffer.from(
        `<rss xmlns:gdacs="http://www.gdacs.org"><channel><item><gdacs:eventtype>TC</gdacs:eventtype>` +
          `<gdacs:eventid>1</gdacs:eventid>${isCurrent}</item></channel></rss>`,
      ),
    ],
  });

describe("a hazard without a place", () => {
  it("has ended where its register says that it is over", () => {
    // A complex is no fire: its members are, and nothing of it was left unread.
    expect(fire({ IncidentTypeCategory: "CX" })).toMatchObject({ ids: [], skipped: {} });
    expect(
      fire({ IncidentTypeCategory: "WF", FireOutDateTime: Date.parse("2026-10-05T10:00:00Z") }),
    ).toMatchObject({ ids: [], settled: [IRWIN] });
    expect(quake({ type: "quarry blast" })).toMatchObject({ ids: [], settled: ["us1", "ak1"] });
    expect(eonet({ closed: "2026-10-05T10:00:00Z" })).toMatchObject({ ids: [], settled: ["E1"] });
    expect(gdacs("<gdacs:iscurrent>false</gdacs:iscurrent>")).toMatchObject({
      ids: [],
      settled: ["TC1"],
    });
  });

  it("is still listed where nobody can read whether it is", () => {
    for (const [read, ids] of [
      [fire({ IncidentTypeCategory: form("CX") }), [IRWIN]],
      [fire({ IncidentTypeCategory: "WF", FireOutDateTime: form(1) }), [IRWIN]],
      [quake({ type: form("quarry blast") }), ["us1", "ak1"]],
      [eonet({ closed: form("2026-10-05") }), ["E1"]],
      [gdacs("<gdacs:iscurrent>maybe</gdacs:iscurrent>"), ["TC1"]],
    ] as const)
      expect(read).toMatchObject({ ids, settled: [] });
  });

  it("ends every record a fire or a quake may be stored under, beside one that says nothing", () => {
    const feed = wfigsFeed();
    const body = JSON.parse(String(features({ IrwinID: IRWIN, IncidentTypeCategory: "CX" })[0]));
    body.features.push(null);
    const out = read("wfigs", feed, { incidents: [Buffer.from(JSON.stringify(body))] });
    expect(out.settled).toEqual([IRWIN]);
  });
});

describe("a CAP message that cannot be read", () => {
  const feed = dwdFeed();
  const info = (event: string, more: object = {}) =>
    ({
      category: ["Met"],
      event,
      urgency: "Immediate",
      severity: "Severe",
      certainty: "Observed",
      eventCode: [{ valueName: "test", value: event }],
      ...more,
    }) as CapInfo;
  const alert = (identifier: string, more: object = {}) =>
    ({
      identifier,
      sender: "x@example.org",
      sent: "2026-10-08T20:00:00Z",
      status: "Actual",
      msgType: "Alert",
      scope: "Public",
      info: [info("Wind"), info("Flood")],
      ...more,
    }) as CapAlert;
  const of = (...ids: string[]) => ({
    references: ids.map((id) => `x@example.org,${id},2026-10-08T19:00:00Z`).join(" "),
  });
  const say = (...alerts: CapAlert[]) => {
    const out = capOutput(alerts, feed, { fetchedAt: AT });
    const local = (ids: readonly string[] = []) =>
      ids.map((id) => id.slice(`oc:situation:${feed.id}:`.length));
    const unread = drainUnread(feed.id);
    return {
      drafted: local(out.situations.map((s) => String(s["id"]))),
      ids: local(unread?.ids),
      settled: local(unread?.settled),
      unnamed: unread?.unnamed ?? 0,
      entries: unread?.entries ?? 0,
    };
  };

  it("keeps each of its hazards, and as many more as it may have", () => {
    expect(say(alert("A"))).toMatchObject({ drafted: ["A", "A#2"] });
    expect(say(alert("A", { sent: "soon" }))).toMatchObject({ ids: ["A", "A#2"], unnamed: 0 });
    // It does not say how many there are.
    const shapeless = { info: form([info("Wind"), info("Flood")]) };
    expect(say(alert("A", shapeless))).toMatchObject({ entries: 1, ids: ["A"], unnamed: 1 });
  });

  it("as an update keeps the message it continues, which has not ended by it", () => {
    for (const lost of [{ sent: "soon" }, { info: form([]) }, { info: [info("")] }])
      expect(say(alert("B", { msgType: "Update", ...of("A"), ...lost }))).toMatchObject({
        drafted: [],
        ids: expect.arrayContaining(["B", "A"]),
        settled: [],
        unnamed: 1,
      });
  });

  it("as an update that gives some of its hazards replaces that message", () => {
    const update = { msgType: "Update", ...of("A"), info: [info("Wind"), info("")] };
    expect(say(alert("B", update))).toMatchObject({
      drafted: ["B"],
      ids: ["B", "B#2"],
      settled: ["A"],
      unnamed: 0,
    });
  });

  it("as a cancel ends the message it cancels, listed or not", () => {
    const cancel = { msgType: "Cancel", ...of("A"), sent: "soon" };
    for (const listed of [[], [alert("A")]])
      expect(say(...listed, alert("C", cancel))).toMatchObject({
        drafted: [],
        ids: ["C", "C#2"],
        settled: ["A"],
        unnamed: 0,
      });
    // Nobody can read whether it is more than an exercise.
    expect(say(alert("C", { ...cancel, status: form("Actual") })).settled).toEqual([]);
  });

  it("as a cancel that describes nothing ends that message and keeps no other", () => {
    const cancel = { msgType: "Cancel", ...of("A"), sent: "soon" };
    for (const info of [undefined, []])
      for (const identifier of ["C", ""])
        expect(say(alert(identifier, { ...cancel, info }))).toMatchObject({
          entries: 1,
          ids: [],
          settled: ["A"],
          unnamed: 0,
        });
    // It ends nothing where nobody can read that it is more than an exercise.
    const unsure = { ...cancel, info: undefined, status: form("Actual") };
    expect(say(alert("C", unsure))).toMatchObject({ ids: [], settled: [], unnamed: 0 });
  });

  it("as an answer to others keeps nothing", () => {
    for (const msgType of ["Ack", "Error"])
      expect(say(alert("C", { msgType, ...of("A"), sent: "soon", info: undefined }))).toMatchObject(
        { ids: [], settled: [], unnamed: 0 },
      );
  });
});
