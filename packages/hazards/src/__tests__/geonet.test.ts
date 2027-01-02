import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AnsweredRequest } from "@openconditions/ingest-framework/importer";
import { describe, expect, it } from "vitest";
import {
  GEONET_ID,
  geonetAddSolution,
  geonetDraft,
  geonetFeatures,
  geonetRevision,
  geonetSelect,
  geonetSolutions,
} from "../formats/geonet.js";
import { GEONET_ACQUISITION } from "../geonet/operations.js";
import { parseGeonet, planGeonet } from "../geonet/reader.js";
import { catalogFeed } from "./helpers/hazards-feed.js";
import { sealFailures } from "./helpers/seal.js";

const body = (name: string) => readFileSync(new URL(`./fixtures/geonet/${name}`, import.meta.url));
const feed = () => catalogFeed("nz-geonet-quakes");
const AT = "2026-11-07T12:00:00Z";
const history = () => geonetFeatures(body("history.geojson"));
const newest = () => history()[0]!;
const props = (f: Record<string, unknown>) => f["properties"] as Record<string, unknown>;

describe("GeoNet exact authority and preferred solutions", () => {
  it.each([["best"], ["deleted"], {}, null, 1])(
    "rejects a non-string discovery quality %j",
    (quality) => {
      const f = newest();
      props(f)["quality"] = quality;
      expect(() =>
        geonetFeatures(Buffer.from(JSON.stringify({ type: "FeatureCollection", features: [f] }))),
      ).toThrow("quality");
    },
  );
  it("retains the exact bounded capture bytes and named extras policy", () => {
    const receipt = JSON.parse(body("captures.json").toString("utf8"));
    for (const capture of receipt.captures) {
      expect(createHash("sha256").update(body(capture.file)).digest("hex")).toBe(capture.sha256);
      expect(body(capture.file).length).toBe(capture.bytes);
    }
    expect(feed().extrasAllow).toEqual(["geonetQuality", "geonetLocality", "geonetLocalityMmi"]);
  });
  it("omits absent optional measurements rather than manufacturing zero", () => {
    const f = newest();
    props(f)["depth"] = null;
    props(f)["magnitude"] = null;
    props(f)["mmi"] = null;
    const d = geonetDraft(feed(), f, undefined, AT)!;
    expect(d).not.toHaveProperty("details.depth");
    expect(d).not.toHaveProperty("details.magnitude");
    expect(d).not.toHaveProperty("extras.geonetLocalityMmi");
  });
  it("uses the precise preferred XML origin and typed magnitude, not another solution", () => {
    const xml = geonetSolutions(body("event.xml"));
    expect(xml).toHaveLength(1);
    expect(xml[0]).toMatchObject({
      id: "2026p837394",
      type: "earthquake",
      time: "2026-11-06T20:03:41.541356Z",
      point: [176.9921112060547, -38.02727127075195],
      depth: 3969.5246219635,
      magnitude: { value: 2.1407037605271118, scale: "MLv" },
      reviewed: true,
    });
    const draft = geonetDraft(feed(), newest(), xml[0], AT)!;
    expect(draft).toMatchObject({
      id: "oc:situation:nz-geonet-quakes:2026p837394",
      externalIds: [{ scheme: "geonet:event", id: "2026p837394" }],
      provenance: { sourceUpdatedAt: "2026-11-06T20:06:22.536Z" },
      freshness: { fetchedAt: AT, expiresAt: "2026-11-09T20:03:41.541Z" },
      details: {
        magnitude: { value: 2.1407037605271118, scale: "MLv" },
        depth: { value: 3969.5246219635, unit: "m" },
        reviewed: true,
      },
      extras: { geonetQuality: "best", geonetLocalityMmi: 3 },
    });
    expect(draft["details"]).not.toHaveProperty("mmi");
    expect(sealFailures([draft])).toEqual([]);
  });
  it("resolves a BED prefix inherited from eventParameters", () => {
    const xml = body("event.xml").toString();
    const prefixed = xml
      .replace("<eventParameters ", '<eventParameters xmlns:b="http://quakeml.org/xmlns/bed/1.2" ')
      .replaceAll("preferredOriginID>", "b:preferredOriginID>");
    expect(geonetSolutions(Buffer.from(prefixed))).toEqual(geonetSolutions(body("event.xml")));
  });

  it("checks the namespace of each repeated origin in its own scope", () => {
    const bed = "http://quakeml.org/xmlns/bed/1.2";
    const xml = body("event.xml")
      .toString()
      .replace(
        "<origin ",
        `<bed:origin xmlns:bed="${bed}" publicID="unused"/><bed:origin xmlns:bed="${bed}" `,
      )
      .replace("</origin>", "</bed:origin>");
    expect(geonetSolutions(Buffer.from(xml))).toEqual(geonetSolutions(body("event.xml")));
    const rebound = xml.replace(
      `xmlns:bed="${bed}" publicID="smi:`,
      'xmlns:bed="urn:other" publicID="smi:',
    );
    expect(() => geonetSolutions(Buffer.from(rebound))).toThrow(
      "Invalid GeoNet XML namespace: bed:origin",
    );
  });

  it("ignores an anonymous magnitude and its clocks without an explicit preference", () => {
    const xml = body("event.xml")
      .toString()
      .replace(/<preferredMagnitudeID>[^<]+<\/preferredMagnitudeID>/, "")
      .replace(/<magnitude publicID="[^"]+">/, "<magnitude>");
    const solution = geonetSolutions(Buffer.from(xml))[0]!;
    expect(solution.preferredMagnitude).toBeUndefined();
    expect(solution).not.toHaveProperty("magnitude");
    expect(solution.clocks.magnitude).toEqual({});
  });

  it("selects history by modification time regardless of response order", () => {
    const h = history();
    const f = newest();
    delete props(f)["modificationTime"];
    expect(props(geonetRevision(f, h, AT))["modificationTime"]).toBe("2026-11-06T20:06:22.536Z");
    expect(geonetRevision(f, [...h].reverse(), AT)).toEqual(geonetRevision(f, h, AT));
    expect(geonetRevision(f, [], AT)).toBe(f);
  });
  it.each([
    ["2026-11-06T20:06:22.536Z", "2026-11-06T20:06:22.536000Z"],
    ["2026-11-06T20:06:22.000Z", "2026-11-06T20:06:22Z"],
  ])(
    "prefers exact clock evidence over the millisecond bucket %s in either order",
    (bucket, exact) => {
      const detail = newest(),
        a = newest(),
        b = newest();
      delete props(detail)["modificationTime"];
      props(a)["modificationTime"] = bucket;
      props(b)["modificationTime"] = exact;
      const solution = geonetSolutions(body("event.xml"))[0]!;
      for (const order of [
        [a, b],
        [b, a],
      ]) {
        const current = geonetRevision(detail, order, AT);
        expect(props(current)["modificationTime"]).toBe(exact);
        expect(() => geonetDraft(feed(), current, solution, AT)).toThrow("revision conflict");
      }
    },
  );

  it("does not let older history override a newer dated detail", () => {
    const detail = newest();
    props(detail)["modificationTime"] = "2026-11-07T10:00:00Z";
    expect(geonetRevision(detail, history(), AT)).toEqual(detail);
  });
  it.each(["best", "automatic", "preliminary"])(
    "keeps %s quality without inventing review, scale or source clock",
    (quality) => {
      const f = newest();
      props(f)["quality"] = quality;
      delete props(f)["modificationTime"];
      props(f)["mmi"] = -1;
      const d = geonetDraft(feed(), f, undefined, AT)!;
      expect(d["details"]).not.toHaveProperty("reviewed");
      expect(d["details"]).not.toHaveProperty("magnitude");
      expect(d["details"]).toMatchObject({ depth: { value: 3969.524621963501, unit: "m" } });
      expect(d["extras"]).toEqual({
        geonetQuality: quality,
        geonetLocality: "5 km south of Whakatane",
      });
      expect(d["provenance"]).not.toHaveProperty("sourceUpdatedAt");
    },
  );
  it("accepts historical numeric IDs and preserves identity across changed origin/depth/MMI", () => {
    expect(GEONET_ID.test("12345")).toBe(true);
    expect(GEONET_ID.test("1234567")).toBe(true);
    const a = newest();
    const b = newest();
    props(b)["time"] = "2026-11-06T20:03:42Z";
    props(b)["depth"] = 10;
    props(b)["mmi"] = 2;
    const da = geonetDraft(feed(), a, undefined, AT)!;
    const db = geonetDraft(feed(), b, undefined, AT)!;
    expect(db["id"]).toBe(da["id"]);
    expect(db["details"]).toMatchObject({ depth: { value: 10000, unit: "m" } });
    expect(db["extras"]).toHaveProperty("geonetLocalityMmi", 2);
  });
  it("explicit deletion is terminal even without geometry", () => {
    const f = newest();
    props(f)["quality"] = "deleted";
    f["geometry"] = null;
    expect(geonetDraft(feed(), f, undefined, AT)).toBeNull();
  });
  it("ends a deleted event whose last solution is older, and none on an older word", () => {
    const solution = geonetSolutions(body("event.xml"))[0]!;
    const f = newest();
    props(f)["quality"] = "deleted";
    props(f)["modificationTime"] = "2026-11-06T21:00:00.000Z";
    expect(geonetDraft(feed(), f, solution, AT)).toBeNull();
    props(f)["modificationTime"] = "2026-11-06T20:05:00.000Z";
    expect(() => geonetDraft(feed(), f, solution, AT)).toThrow("revision conflict");
  });
  it("refuses malformed geometry, missing identity/time and mismatched enrichment", () => {
    const f = newest();
    f["geometry"] = { type: "Point", coordinates: [200, -38] };
    expect(() => geonetDraft(feed(), f, undefined, AT)).toThrow();
    const missing = newest();
    delete props(missing)["time"];
    expect(() => geonetDraft(feed(), missing, undefined, AT)).toThrow();
    expect(() =>
      geonetDraft(feed(), newest(), { ...geonetSolutions(body("event.xml"))[0]!, id: "12345" }, AT),
    ).toThrow();
  });
  it("fails closed for malformed XML and a detail without its history", () => {
    expect(() => geonetSolutions(Buffer.from("<quakeml>"))).toThrow();
    const detail = {
      operation: "detail",
      arguments: { item: "2026p837394" },
      status: 200,
      fetchedAt: AT,
      body: Buffer.from(JSON.stringify({ type: "FeatureCollection", features: [newest()] })),
    };
    expect(() =>
      parseGeonet(feed(), {}, { fetchedAt: AT, reference: {}, answers: [detail] }),
    ).toThrow("history incomplete");
  });
});

describe("GeoNet's plan", () => {
  const ctx = { fetchedAt: AT, reference: {}, retained: [] };
  const answer = (
    operation: string,
    status: number,
    body?: string,
    item?: string,
  ): AnsweredRequest => ({
    operation,
    arguments: item === undefined ? {} : { item },
    status,
    fetchedAt: AT,
    ...(body === undefined ? {} : { body: Buffer.from(body) }),
  });
  const empty = '{"type":"FeatureCollection","features":[]}';
  const spanOf = (step: ReturnType<typeof planGeonet>) => {
    if (!("operations" in step)) throw new Error("no window");
    const { start, end } = step.operations[0]!.arguments;
    return Date.parse(String(end)) - Date.parse(String(start));
  };

  it("halves an interval that holds too many, each half first, down to the least one", () => {
    let step = planGeonet(feed(), [], ctx);
    step = planGeonet(feed(), [answer("recent", 200, empty)], { ...ctx, progress: step.progress });
    const spans = [spanOf(step)];
    expect(() => {
      for (let i = 0; i < 64; i++) {
        step = planGeonet(feed(), [answer("window", 413)], { ...ctx, progress: step.progress });
        spans.push(spanOf(step));
      }
    }).toThrow("GeoNet minimum partition still exceeds service cap");
    expect(spans).toHaveLength(12);
    expect(spans.at(-1)).toBeLessThanOrEqual(60_000);
  });

  it("follows no more events than it may, instead of leaving some out", () => {
    const step = planGeonet(feed(), [], ctx);
    const many = {
      type: "FeatureCollection",
      features: Array.from({ length: 513 }, (_, i) => {
        const f = newest();
        props(f)["publicID"] = String(10000 + i);
        return f;
      }),
    };
    expect(() =>
      planGeonet(feed(), [answer("recent", 200, JSON.stringify(many))], {
        ...ctx,
        progress: step.progress,
      }),
    ).toThrow("GeoNet event budget exhausted");
  });

  it("takes an empty answer for no statement: a followed event it says nothing of stays", () => {
    const retained = ["2026p837394"];
    const out = parseGeonet(
      feed(),
      {},
      {
        ...ctx,
        retained,
        answers: [
          answer("recent", 200, empty),
          answer("window", 204),
          answer("detail", 204, undefined, "2026p837394"),
        ],
      },
    );
    expect(out.ended).toEqual([]);
    expect(out.situations).toEqual([]);
    expect(out.situationsComplete).toBe(false);
  });

  it("reports a quake the service has not classified yet by what its own API says of it", () => {
    const item = "2026p837394";
    const unclassified = body("event.xml").toString().replace("<type>earthquake</type>", "");
    expect(unclassified).not.toContain("<type>earthquake</type>");
    const detail = JSON.stringify({ type: "FeatureCollection", features: [newest()] });
    const answers = [
      answer("recent", 200, detail),
      answer("window", 200, unclassified),
      answer("detail", 200, detail, item),
      answer("history", 200, body("history.geojson").toString(), item),
      answer("solution", 200, unclassified, item),
    ];
    const out = parseGeonet(feed(), {}, { ...ctx, answers });
    expect(out.ended).toEqual([]);
    expect(out.situations).toMatchObject([{ id: `oc:situation:nz-geonet-quakes:${item}` }]);
    expect(out.situations[0]).not.toHaveProperty("details.magnitude");
    // The next poll finds it classified.
    const later = parseGeonet(feed(), {}, {
      ...ctx,
      state: out.state,
      answers: answers.map((a) =>
        a.arguments["item"] && a.operation === "solution"
          ? answer("solution", 200, body("event.xml").toString(), item)
          : a,
      ),
    } as never);
    expect(later.situations).toMatchObject([{ details: { magnitude: { scale: "MLv" } } }]);
  });

  it("takes a quake revised while the poll still asks, and none of another day", () => {
    const item = "2026p837394";
    const detail = JSON.stringify({ type: "FeatureCollection", features: [newest()] });
    // The poll began nine minutes before the revision, and came to this quake ten minutes in.
    const began = "2026-11-06T19:57:22.536Z";
    const poll = (askedAt: string) =>
      parseGeonet(
        feed(),
        {},
        {
          ...ctx,
          fetchedAt: began,
          answers: [
            answer("detail", 200, detail, item),
            answer("history", 200, body("history.geojson").toString(), item),
            answer("solution", 200, body("event.xml").toString(), item),
          ].map((a) => ({ ...a, fetchedAt: askedAt })),
        },
      );
    expect(poll("2026-11-06T20:07:22.536Z").situations).toHaveLength(1);
    expect(() => poll(began)).toThrow(/Future GeoNet (revision|XML clock) of 2026p837394/);
  });

  it("names the event and what is wrong with it", () => {
    const xml = body("event.xml").toString();
    const nowhere = xml.replace(/<latitude>[\s\S]*?<\/latitude>/g, "");
    expect(() => geonetSolutions(Buffer.from(nowhere))).toThrow(
      "Malformed GeoNet origin of 2026p837394 (latitude)",
    );
  });

  it("keeps an absent source clock absent where the history holds none", () => {
    const f = newest();
    delete props(f)["modificationTime"];
    const body = JSON.stringify({ type: "FeatureCollection", features: [f] });
    const item = "2026p837394";
    const out = parseGeonet(
      feed(),
      {},
      {
        ...ctx,
        answers: [
          answer("detail", 200, body, item),
          answer("history", 200, empty, item),
          answer("solution", 204, undefined, item),
        ],
      },
    );
    expect(out.situations).toHaveLength(1);
    expect(out.ended).toEqual([]);
    expect(out.situations[0]).not.toHaveProperty("provenance.sourceUpdatedAt");
    expect(out.situations[0]).not.toHaveProperty("details.magnitude");
  });
});

describe("GeoNet XML revision ordering", () => {
  it("preserves preferred references and component clocks", () => {
    const s = geonetSolutions(body("event.xml"))[0]!;
    expect(s.preferredOrigin).toBe("smi:nz.org.geonet/Origin/20261106200544.993381.24606");
    expect(s.preferredMagnitude).toBe("smi:nz.org.geonet/Magnitude/20261106200610.51543.24633");
    expect(s.clocks.event.modified).toBe("2026-11-06T20:06:22.536381Z");
  });
  it("orders classification transitions in both directions regardless of duplicate order", () => {
    const older = geonetSolutions(body("event.xml"))[0]!;
    for (const type of ["earthquake", "quarry blast"]) {
      const a = structuredClone(older);
      a.type = type === "earthquake" ? "quarry blast" : "earthquake";
      const b = structuredClone(older);
      b.type = type;
      b.clocks.event.modified = "2026-11-07T10:00:00Z";
      expect(geonetSelect(a, b)).toEqual(b);
      expect(geonetSelect(b, a)).toEqual(b);
    }
  });
  it("rejects conflicting equal or absent event clocks and unordered preferred magnitudes", () => {
    const a = geonetSolutions(body("event.xml"))[0]!;
    const b = structuredClone(a);
    b.magnitude = { value: 4, scale: "Mw" };
    b.preferredMagnitude = "smi:nz.org.geonet/other";
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const)
      expect(() => geonetSelect(x, y)).toThrow();
    b.clocks.event.modified = "2026-11-07T10:00:00Z";
    expect(() => geonetSelect(a, b)).toThrow();
    b.clocks.magnitude = { created: "2026-11-07T09:59:00Z" };
    expect(geonetSelect(a, b)).toEqual(b);
    expect(geonetSelect(b, a)).toEqual(b);
    a.clocks.event = {};
    b.clocks.event = {};
    expect(() => geonetSelect(a, b)).toThrow();
  });
});

describe("GeoNet supplied values are validated before terminal handling", () => {
  it.each(["depth", "mmi", "magnitude", "modificationTime"])(
    "rejects invalid supplied %s on deleted records",
    (key) => {
      const f = newest();
      props(f)["quality"] = "deleted";
      props(f)[key] = "broken";
      expect(() => geonetDraft(feed(), f, undefined, AT)).toThrow();
    },
  );
  it.each([
    ["<evaluationMode>manual</evaluationMode>", "<evaluationMode>unknown</evaluationMode>"],
    ["<preferredOriginID>", "<preferredOriginID>broken-"],
    ["<type>earthquake</type>", "<type>unknown</type>"],
    ["<depth><value>", "<depth><value>bad"],
  ])("rejects semantic XML corruption of %s", (from, to) => {
    expect(() =>
      geonetSolutions(Buffer.from(body("event.xml").toString().replaceAll(from, to))),
    ).toThrow();
  });
});

it("rejects conflicting older duplicate ties in every arrival order", () => {
  const a = geonetSolutions(body("event.xml"))[0]!;
  const b = structuredClone(a);
  b.type = "quarry blast";
  const c = structuredClone(a);
  c.clocks.event.modified = "2026-11-07T10:00:00Z";
  for (const order of [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ]) {
    expect(() => {
      const candidates = new Map();
      for (const s of order) geonetAddSolution(candidates, s, AT);
    }).toThrow();
  }
});

it("omits a magnitude with absent type but rejects a supplied invalid type", () => {
  const xml = body("event.xml").toString();
  expect(
    geonetSolutions(Buffer.from(xml.replaceAll("<type>MLv</type>", "")))[0],
  ).not.toHaveProperty("magnitude");
  expect(() =>
    geonetSolutions(Buffer.from(xml.replaceAll("<type>MLv</type>", "<type/>"))),
  ).toThrow();
});

it("compares origin instants without discarding submillisecond disagreements", () => {
  const detail = newest();
  const copy = newest();
  props(copy)["time"] = "2026-11-06T20:03:41.541000Z";
  expect(geonetRevision(detail, [copy], AT)).toEqual(detail);
  props(copy)["time"] = "2026-11-06T20:03:41.541001Z";
  expect(() => geonetRevision(detail, [copy], AT)).toThrow("Conflicting GeoNet history clock");
});

describe("GeoNet magnitude updates in the same API millisecond", () => {
  const undated = () => {
    const detail = newest();
    delete props(detail)["modificationTime"];
    return detail;
  };
  const alternative = () => {
    const row = newest();
    Object.assign(props(row), { magnitude: 2.7, mmi: 4 });
    return row;
  };
  const exact = geonetSolutions(body("event.xml"))[0]!;

  it("requires independent detail and exact confirmation in either history order", () => {
    const other = alternative();
    const matching = newest();
    const detail = undated();
    for (const rows of [
      [matching, other],
      [other, matching],
    ]) {
      expect(geonetRevision(detail, rows, AT, { exact })).toBe(matching);
      expect(() => geonetRevision(detail, rows, AT)).toThrow("Conflicting");
      expect(() => geonetRevision(detail, rows, AT, { prior: alternative(), exact })).toThrow(
        "Conflicting",
      );
      expect(() =>
        geonetRevision(detail, rows, AT, {
          exact: { ...exact, magnitude: { value: 2.7, scale: "MLv" } },
        }),
      ).toThrow("Conflicting");
    }
    expect(() => geonetRevision(detail, [other], AT, { exact })).toThrow("detail/history conflict");
  });

  it.each([
    ["magnitude", props(newest())["magnitude"]],
    ["magnitude", Number(props(newest())["magnitude"]) + 1e-8],
    ["magnitude", null],
    ["quality", "deleted"],
    ["depth", 10],
    ["modificationTime", "2026-11-06T20:06:22.536000Z"],
  ] as const)("refuses ambiguous or unrelated changes to %s (%s)", (key, value) => {
    const other = alternative();
    props(other)[key] = value;
    expect(() => geonetRevision(undated(), [newest(), other], AT, { exact })).toThrow(
      "Conflicting",
    );
  });
});

it("rejects conflicting history ties with equivalent clock spellings", () => {
  const a = newest(),
    b = newest();
  props(a)["modificationTime"] = "2026-11-07T10:00:00Z";
  props(b)["modificationTime"] = "2026-11-07T10:00:00.000Z";
  props(b)["quality"] = "deleted";
  expect(() => geonetRevision(a, [b], AT)).toThrow();
});

it("compares persisted preferred solutions independently of JSON object key order", () => {
  const solution = geonetSolutions(body("event.xml"))[0]!;
  const reorder = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(reorder)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .reverse()
              .map(([k, x]) => [k, reorder(x)]),
          )
        : v;
  const persisted = reorder(solution) as typeof solution;
  expect(() => geonetSelect(persisted, solution)).not.toThrow();
  persisted.magnitude = { ...persisted.magnitude!, value: 9 };
  expect(() => geonetSelect(persisted, solution)).toThrow("Incomparable");
});

const COMPONENT_AT = "2026-11-09T10:00:54.987Z";
const componentRevision = () =>
  geonetRevision(
    geonetFeatures(body("component-clock-detail.geojson"))[0]!,
    geonetFeatures(body("component-clock-history.geojson")),
    COMPONENT_AT,
  );

it("joins the captured preferred-magnitude update without changing the event clock", () => {
  const current = componentRevision();
  const solution = geonetSolutions(body("component-clock.xml"))[0]!;
  expect(props(current)["modificationTime"]).toBe("2026-11-08T21:30:01.678Z");
  expect(solution.clocks.event.modified).toBe("2026-11-08T21:29:52.729711Z");
  expect(solution.clocks.magnitude.modified).toBe("2026-11-08T21:30:01.678579Z");
  expect(geonetDraft(feed(), current, solution, COMPONENT_AT)).toHaveProperty(
    "provenance.sourceUpdatedAt",
    "2026-11-08T21:30:01.678Z",
  );
});

it("orders a preferred magnitude update independently but rejects changed classification and regressed origin", () => {
  const a = geonetSolutions(body("component-clock.xml"))[0]!;
  const b = structuredClone(a);
  b.clocks.magnitude.modified = "2026-11-08T21:30:02.678579Z";
  b.magnitude!.value += 0.1;
  expect(geonetSelect(a, b)).toBe(b);
  expect(geonetSelect(b, a)).toBe(b);
  const classified = structuredClone(b);
  classified.type = "quarry blast";
  expect(() => geonetSelect(a, classified)).toThrow();
  const regressed = structuredClone(b);
  regressed.clocks.origin.modified = "2026-11-08T21:29:51Z";
  expect(() => geonetSelect(a, regressed)).toThrow();
  const tied = structuredClone(a);
  tied.magnitude!.value += 0.1;
  expect(() => geonetSelect(a, tied)).toThrow();
});
it("canonicalizes equivalent instants without collapsing distinct microsecond revisions", () => {
  const a = geonetSolutions(body("event.xml"))[0]!;
  const b = structuredClone(a);
  b.clocks.event.modified = "2026-11-06T20:06:22.536381000Z";
  expect(geonetSelect(a, b)).toBe(a);
  b.clocks.event.modified = "2026-11-06T20:06:22.536382Z";
  expect(geonetSelect(a, b)).toBe(b);
});
it("rejects stale API information and mismatched high precision rather than rounding revisions away", () => {
  const current = componentRevision();
  const solution = geonetSolutions(body("component-clock.xml"))[0]!;
  for (const time of [
    "2026-11-08T21:29:52.729Z",
    "2026-11-08T21:30:01.678580Z",
    "2026-11-08T21:30:01Z",
  ]) {
    props(current)["modificationTime"] = time;
    expect(() => geonetDraft(feed(), current, solution, COMPONENT_AT)).toThrow("revision conflict");
  }
  props(current)["modificationTime"] = "2026-11-08T21:30:01.678579000Z";
  expect(geonetDraft(feed(), current, solution, COMPONENT_AT)).not.toBeNull();
});

it("ignores clocks of an unselected magnitude and rejects a missing selected clock", () => {
  const current = componentRevision();
  const raw = body("component-clock.xml").toString();
  const extra = `<magnitude publicID="smi:nz.org.geonet/unselected"><mag><value>9</value></mag><type>Mw</type><creationInfo><creationTime>2026-11-09T09:00:00Z</creationTime></creationInfo></magnitude>`;
  const solution = geonetSolutions(Buffer.from(raw.replace("</event>", extra + "</event>")))[0]!;
  expect(geonetDraft(feed(), current, solution, COMPONENT_AT)).not.toBeNull();
  solution.clocks.magnitude = {};
  expect(() => geonetDraft(feed(), current, solution, COMPONENT_AT)).toThrow("revision conflict");
});

it("leaves a whole generation five minutes and 1,800 requests, retries included", () => {
  expect(GEONET_ACQUISITION).toMatchObject({ timeoutSec: 300, requests: 1_800, retries: 2 });
});
