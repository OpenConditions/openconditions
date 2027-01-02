import { describe, expect, it } from "vitest";
import type { Answered } from "../../importers/operations.js";
import { geonetChecks } from "../geonet-checks.js";

/**
 * What the service itself holds a GeoNet reader to. Each case is an event in
 * force and a next poll whose reader claims more than GeoNet said.
 */
const ID = "2026p837394";
const BEFORE = "2026-11-09T11:00:00.000Z";
const AT = "2026-11-09T12:00:00.000Z";
type Rec = Record<string, unknown>;

const feature = (properties: Rec = {}, publicID = ID) => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [176.1, -39.2] },
  properties: {
    publicID,
    time: "2026-11-09T10:00:00.000Z",
    modificationTime: "2026-11-09T10:10:00.000Z",
    magnitude: 4.2,
    quality: "best",
    ...properties,
  },
});
const clocks = (modified = "2026-11-09T10:10:00.123456Z") => ({
  event: { created: "2026-11-09T10:01:00Z", modified },
  origin: { created: "2026-11-09T10:01:00Z" },
  magnitude: {},
});
const solution = (over: Rec = {}) => ({
  id: ID,
  type: "earthquake",
  time: "2026-11-09T10:00:00.000Z",
  point: [176.1, -39.2],
  preferredOrigin: "o1",
  clocks: clocks(),
  ...over,
});
const quakeml = (type: string, modified?: string) => `<?xml version="1.0"?>
<q:quakeml xmlns:q="http://quakeml.org/xmlns/quakeml/1.2" xmlns="http://quakeml.org/xmlns/bed/1.2">
<eventParameters><event publicID="smi:nz.org.geonet/${ID}">
<preferredOriginID>o1</preferredOriginID><type>${type}</type>
<creationInfo><creationTime>2026-11-09T10:01:00Z</creationTime><modificationTime>${clocks(modified).event.modified}</modificationTime></creationInfo>
<origin publicID="o0"><time><value>2026-11-09T09:00:00Z</value></time></origin>
<origin publicID="o1"><time><value>2026-11-09T10:00:00.000Z</value></time><creationInfo><creationTime>2026-11-09T10:01:00Z</creationTime></creationInfo></origin>
</event></eventParameters></q:quakeml>`;

const answer = (operation: string, status: number, body?: unknown, item = ID): Answered =>
  ({
    request: { operation, arguments: operation === "window" ? {} : { item } },
    status,
    fetchedAt: AT,
    ...(body === undefined
      ? {}
      : { body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) }),
  }) as unknown as Answered;
const collection = (...features: unknown[]) => ({ type: "FeatureCollection", features });
const silence = ["window", "detail", "history", "solution"].map((op) => answer(op, 204));

/** One poll over `held`, whose reader proposes `next` from `answers`. */
function check(
  held: Rec | undefined,
  next: unknown,
  {
    answers = silence,
    ended = [],
    published = [],
    retained = [ID],
    floor,
  }: {
    floor?: number;
    answers?: Answered[];
    ended?: string[];
    published?: string[];
    retained?: string[];
  } = {},
) {
  const state = (data: unknown, above?: number) => ({
    version: 1,
    data: Buffer.from(JSON.stringify({ events: data, ...(above ? { floor: above } : {}) })),
  });
  return geonetChecks.check(
    {
      attempt: { at: AT },
      held: held && { ...state(held), asOf: BEFORE },
      retained,
    } as never,
    {
      state: state(next, floor),
      output: { situations: published.map((id) => ({ provenance: { recordId: id } })), ended },
    } as never,
    { answers } as never,
    undefined as never,
  );
}
const inForce = { [ID]: { feature: feature(), solution: solution() } };

describe("a GeoNet poll that answered nothing", () => {
  it("leaves every event as it was", () => {
    expect(check(inForce, inForce).coverage).toEqual({
      from: "2026-11-06T12:00:00.000Z",
      until: AT,
    });
  });

  it("ends none, whatever its reader says", () => {
    expect(() => check(inForce, inForce, { ended: [ID] })).toThrow("nothing says so");
    const deleted = { [ID]: { ...inForce[ID], feature: feature({ quality: "deleted" }) } };
    expect(() => check(inForce, deleted, { ended: [ID] })).toThrow("was not received");
    const blast = { [ID]: { ...inForce[ID], solution: solution({ type: "quarry blast" }) } };
    expect(() => check(inForce, blast, { ended: [ID] })).toThrow("was not received");
  });

  it("loses no revision of one, nor its clock", () => {
    expect(() => check(inForce, {})).toThrow("forgets");
    expect(() => check(inForce, { [ID]: {} })).toThrow();
    expect(() => check(inForce, { [ID]: { feature: feature() } })).toThrow("loses the solution");
    expect(() => check(inForce, { [ID]: { solution: solution() } })).toThrow("loses the feature");
  });

  it("forgets only one that is neither shown nor in the coverage", () => {
    const old = feature({ time: "2026-11-01T10:00:00.000Z" });
    expect(() => check({ [ID]: { feature: old } }, {}, { retained: [] })).not.toThrow();
    expect(() => check({ [ID]: { feature: old } }, {})).toThrow("forgets");
  });
});

/** A line of the catalogue's list. */
const line = (id = ID, rest = "2026-11-09T10:00:00|-39.2|176.1|4.2|earthquake") => `${id}|${rest}`;
const list = (...lines: string[]) =>
  answer(
    "window",
    200,
    ["#EventID|Time|Latitude|Longitude|Magnitude|EventType", ...lines].join("\n"),
  );

describe("an event that is published without being asked for", () => {
  const known = { [ID]: { ...inForce[ID], line: line() } };
  const restate =
    (next: unknown, answers: Answered[], held: Rec = known) =>
    () =>
      check(held, next, { answers, published: [ID] });

  it("is as the poll before left it, and a list of this one has the line it was read under", () => {
    expect(restate(known, [list(line("2026p000001"), line())])).not.toThrow();
    for (const answers of [
      silence,
      [list(line("2026p000001"))],
      [list(line(ID, "2026-11-09T10:00:00|-39.2|176.1|4.3|earthquake"))],
      [list(line(ID, "2026-11-09T10:00:00|-39.2|176.1|4.2|quarry blast"))],
      [answer("detail", 204, undefined), answer("solution", 200, quakeml("earthquake"))],
    ])
      expect(restate(known, answers)).toThrow("published without its detail");
  });

  it("is none whose line or report the reader has from nowhere", () => {
    const other = line(ID, "2026-11-09T10:00:00|-39.2|176.1|9.9|earthquake");
    const invented = { [ID]: { ...inForce[ID], line: other } };
    expect(restate(invented, [list(line())])).toThrow("line of 2026p837394 that was not received");
    expect(restate(invented, [list(other)])).toThrow("published without its detail");
    expect(restate(inForce, [list(line())], inForce)).toThrow("published without its detail");
    const unread = { [ID]: { solution: solution(), line: line() } };
    expect(restate(unread, [list(line())], unread)).toThrow("published without its detail");
    const deleted = { [ID]: { ...known[ID], feature: feature({ quality: "deleted" }) } };
    expect(restate(deleted, [list(line())], deleted)).toThrow("published though it has ended");
  });

  it("may be due again at an instant, and at nothing else", () => {
    const due = (again: unknown) => ({ [ID]: { ...known[ID], again } });
    expect(restate(due(AT), [list(line())])).not.toThrow();
    expect(restate(due("soon"), [list(line())])).toThrow();
  });
});

describe("an event that is left out", () => {
  const many = [list(...Array.from({ length: 385 }, (_, n) => line(`2026p${100_000 + n}`)))];

  it("is weaker than the floor, which only a long list gives", () => {
    const coverage = check(inForce, {}, { answers: many, floor: 4.3 }).coverage;
    expect(coverage).toMatchObject({ above: 4.3 });
    expect(() => check(inForce, {}, { answers: many, floor: 4.2 })).toThrow("forgets");
    expect(() => check(inForce, {}, { answers: many })).toThrow("forgets");
    const few = [list(line())];
    expect(() => check(inForce, {}, { answers: few, floor: 9 })).toThrow("though there are few");
    const unknown = { [ID]: { feature: feature({ magnitude: null }) } };
    expect(() => check(unknown, {}, { answers: many, floor: 9 })).toThrow("forgets");
  });
});

describe("a revision of a GeoNet event", () => {
  const received = (body: unknown) => [answer("detail", 200, collection(body))];

  it("counts as GeoNet sent it, and ends the event where it says so", () => {
    const deleted = feature({ quality: "deleted", modificationTime: "2026-11-09T11:30:00.000Z" });
    const next = { [ID]: { ...inForce[ID], feature: deleted } };
    expect(() => check(inForce, next, { answers: received(deleted), ended: [ID] })).not.toThrow();
    expect(() => check(inForce, next, { answers: received(deleted), published: [ID] })).toThrow(
      "published though it has ended",
    );
    // Of another event, it says nothing of this one.
    const elsewhere = [answer("detail", 200, collection(deleted), "2026p000001")];
    expect(() => check(inForce, next, { answers: elsewhere, ended: [ID] })).toThrow(
      "was not received",
    );
  });

  it("comes of GeoNet's own QuakeML, with the type and the clocks it has there", () => {
    const at = "2026-11-09T11:30:00Z";
    const blast = (modified = at) => ({
      [ID]: {
        ...inForce[ID],
        solution: solution({ type: "quarry blast", clocks: clocks(modified) }),
      },
    });
    const answers = [answer("solution", 200, quakeml("quarry blast", at)), answer("detail", 204)];
    expect(() => check(inForce, blast(), { answers, ended: [ID] })).not.toThrow();
    const still = [answer("solution", 200, quakeml("earthquake", at))];
    expect(() => check(inForce, blast(), { answers: still, ended: [ID] })).toThrow(
      "was not received",
    );
    expect(() => check(inForce, blast("2026-11-09T11:59:00Z"), { answers })).toThrow(
      "was not received",
    );
  });

  it("is never older than the one before, nor without its clock", () => {
    const older = feature({ modificationTime: "2026-11-09T10:09:59.999Z" });
    const undated = feature({ modificationTime: undefined });
    for (const back of [older, undated]) {
      const next = { [ID]: { ...inForce[ID], feature: back } };
      expect(() =>
        check(inForce, next, { answers: received(JSON.parse(JSON.stringify(back))) }),
      ).toThrow("back to an older revision");
    }
    // By less than a millisecond, too.
    const at = "2026-11-09T10:10:00.123455Z";
    const next = { [ID]: { ...inForce[ID], solution: solution({ clocks: clocks(at) }) } };
    const answers = [answer("solution", 200, quakeml("earthquake", at))];
    expect(() => check(inForce, next, { answers })).toThrow("back to an older revision");
  });

  it("is refused where it cannot be compared", () => {
    for (const broken of [
      { feature: feature({ modificationTime: "soon" }) },
      { feature: feature({ modificationTime: null }) },
      { feature: feature({ time: "2026-02-30T00:00:00Z" }) },
      { feature: feature({}, "2026p000001") },
      { solution: solution({ clocks: {} }) },
      { solution: solution({ clocks: clocks("2026-13-09T00:00:00Z") }) },
    ]) {
      expect(() => check(undefined, { [ID]: broken }), JSON.stringify(broken)).toThrow();
      expect(() => check({ [ID]: broken }, inForce), JSON.stringify(broken)).toThrow();
    }
  });
});
