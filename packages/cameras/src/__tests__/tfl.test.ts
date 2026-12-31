import { spawnSync } from "node:child_process";
import {
  __resetSkips,
  drainSkipped,
  type FeedPayloads,
  type ParseOutput,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { catalogFeed, fixture, parseContext, value } from "./helpers/cameras-feed.js";
import { camerasReaders } from "./helpers/readers.js";
import { expectCamerasSealed, sealFailures } from "./helpers/seal.js";

const FETCHED = "2026-10-08T07:00:00Z";

const tflFeed = () => catalogFeed("gb-eng-tfl-cameras");

const parse = (payloads: FeedPayloads): ParseOutput =>
  camerasReaders["tfl"]!.parse(tflFeed(), payloads, parseContext(FETCHED, 3600));

const list = () => JSON.parse(fixture("gb-eng-tfl-jamcams.json").toString("utf8"));
const body = (doc: unknown): Buffer => Buffer.from(JSON.stringify(doc));

type Place = { additionalProperties: { key: string; value: string; modified?: string }[] };
/** A place's additional property of `key`, which a case mutates. */
const property = (place: Place, key: string) =>
  place.additionalProperties.find((p) => p.key === key) ?? expect.unreachable(`no ${key}`);

const ID = "oc:feature:gb-eng-tfl-cameras:JamCams_";
const camera = (out: ParseOutput, id: string) => out.features.find((f) => f["id"] === ID + id);
const reading = (out: ParseOutput, id: string) =>
  out.observations.find((o) => (o["subject"] as { featureId: string }).featureId === ID + id);
const view = (out: ParseOutput, id: string) =>
  (
    camera(out, id)?.["components"] as
      | { name?: unknown; details: Record<string, unknown> }[]
      | undefined
  )?.[0] ?? expect.unreachable(`no camera ${id}`);

describe("tfl", () => {
  beforeEach(() => __resetSkips());

  test("a camera reads its properties by key, with the clip as an mp4 stream", () => {
    const out = parse({ main: [fixture("gb-eng-tfl-jamcams.json")] });
    expectCamerasSealed(out);
    expect(out.features.map((f) => f["id"])).toEqual([
      `${ID}00002.00876`,
      `${ID}00001.07929`,
      `${ID}00001.02255`,
    ]);
    expect(camera(out, "00002.00876")).toMatchObject({
      type: "traffic",
      name: [{ lang: "en", text: "Fore St West Ramp" }],
      location: { geometry: { coordinates: [-0.0733, 51.61461] } },
      details: { kind: "camera", v: 1, refreshSec: 180, imageRedistribution: "allowed" },
    });
    expect(value(reading(out, "00002.00876"))).toEqual({
      v: 1,
      status: "unknown",
      imageUrl: "https://s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/00002.00876.jpg",
      streamUrl: "https://s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/00002.00876.mp4",
      streamType: "mp4",
    });
  });

  test("available=false reads offline", () => {
    const out = parse({ main: [fixture("gb-eng-tfl-jamcams.json")] });
    expect(value(reading(out, "00001.07929"))?.["status"]).toBe("offline");
    expect(value(reading(out, "00001.02255"))?.["status"]).toBe("unknown");
  });

  test("rejects a still in another S3 bucket", () => {
    const doc = list();
    property(doc[0], "imageUrl").value = "https://s3-eu-west-1.amazonaws.com/other-bucket/x.jpg";
    const out = parse({ main: [body(doc)] });
    expect(value(reading(out, "00002.00876"))).not.toHaveProperty("imageUrl");
    expect(out.rejected).toBe(1);
  });

  test("the view's name is its text; a compass direction only for a single compass word", () => {
    const out = parse({ main: [fixture("gb-eng-tfl-jamcams.json")] });
    expect(view(out, "00002.00876")).toMatchObject({
      key: "0",
      name: [{ lang: "en", text: "East Facing (Home)" }],
      details: { direction: { value: "unknown", basis: "compass", compass: "E" } },
    });
    // A road, a junction and a direction together say nothing certain of where it looks.
    expect(view(out, "00001.02255").details["direction"]).toEqual({
      value: "unknown",
      basis: "text",
      text: "WEST-A13 Commercial Rd twds Whitechapel",
    });
    for (const [text, compass] of [
      ["North", "N"],
      ["west facing", "W"],
      ["South East", "SE"],
    ] as const) {
      const doc = list();
      property(doc[0], "view").value = text;
      expect(view(parse({ main: [body(doc)] }), "00002.00876").details["direction"]).toEqual({
        value: "unknown",
        basis: "compass",
        compass,
      });
    }
  });

  test("a view naming a key every object inherits is text, not a compass point", () => {
    const doc = list();
    property(doc[0], "view").value = "constructor";
    const out = parse({ main: [body(doc)] });
    expect(view(out, "00002.00876").details["direction"]).toEqual({
      value: "unknown",
      basis: "text",
      text: "constructor",
    });
    expect(sealFailures(out.features)).toEqual([]);
  });

  test.each([
    ["North (Home) (zoom)", "N"],
    ["North ((Home)", "N"],
    ["North ((Home) South)", undefined],
    ["North (Home", "N"],
    ["North (unclosed", undefined],
    ["North )", "N"],
    ["(North)", undefined],
    ["North (home\nzoom)", "N"],
  ])("preserves direction for %j", (text, compass) => {
    const doc = list();
    property(doc[0], "view").value = text;
    const direction = view(parse({ main: [body(doc)] }), "00002.00876").details["direction"];
    expect(direction).toEqual(
      compass === undefined
        ? { value: "unknown", basis: "text", text }
        : { value: "unknown", basis: "compass", compass },
    );
  });

  test("unclosed view parentheses finish within a bounded child process", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=96",
        "--input-type=module",
        "-e",
        `
        import assert from "node:assert/strict";
        const { parseTfl } = await import(process.argv[1]);
        const { feed, ctx } = JSON.parse(process.argv[2]);
        const out = parseTfl(feed, { main: [Buffer.from(JSON.stringify([
          { id: "bounded", lon: -0.1, lat: 51.5, additionalProperties: [
            { key: "view", value: "North" + "(".repeat(100_000) },
          ] },
        ]))] }, ctx);
        assert.equal(out.features.length, 1);
        assert.deepEqual(out.features[0].components[0].details.direction,
          { value: "unknown", basis: "compass", compass: "N" });
        console.log("decoded");
      `,
        new URL("../../dist/index.js", import.meta.url).href,
        JSON.stringify({ feed: tflFeed(), ctx: parseContext(FETCHED, 3600) }),
      ],
      { encoding: "utf8", timeout: 2000, maxBuffer: 4096 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("decoded");
  });

  test("no camera claims ptz: the view text is not a statement of it", () => {
    const out = parse({ main: [fixture("gb-eng-tfl-jamcams.json")] });
    for (const f of out.features) expect(f["details"]).not.toHaveProperty("ptz");
  });

  test("a property's modified is the record's edit time, never the image time", () => {
    // Live on 2026-10-08 the still of JamCams_00001.03609 was minutes old
    // while every one of its properties said modified 2026-10-08T03:29Z, and
    // about 300 cameras still said 2026-09-24 or 2026-09-30.
    const doc = list();
    property(doc[2], "imageUrl").modified = "2026-10-08T06:59:00Z";
    const out = parse({ main: [body(doc)] });
    for (const r of out.observations) {
      expect(value(r)).not.toHaveProperty("imageAt");
      // The reading is as of the fetch, not of the record's edit.
      expect(r["phenomenonTime"]).toEqual({ instant: FETCHED });
    }
  });

  test("a record without a position is skipped", () => {
    const doc = list();
    delete doc[1].lat;
    delete doc[1].lon;
    const out = parse({ main: [body(doc)] });
    expect(out.features).toHaveLength(2);
    expect(out.rejected ?? 0).toBe(0);
    expect(drainSkipped(tflFeed().id)).toEqual({ no_geometry: 1 });
  });

  test("a record with half a position, or without an id, is malformed", () => {
    const doc = list();
    delete doc[1].lat;
    delete doc[2].id;
    const out = parse({ main: [body(doc)] });
    expect(out.features).toHaveLength(1);
    expect(drainSkipped(tflFeed().id)).toEqual({ malformed: 2 });
  });

  test("a body that is no place list fails the parse", () => {
    expect(() => parse({ main: [body({ message: "Not found" })] })).toThrow();
  });

  test("a camera listed again, in the same or a later payload, is written once", () => {
    const places = list() as Record<string, unknown>[];
    const out = parse({ main: [body([...places, places[0]]), body([places[0]])] });
    expect(out.features).toHaveLength(places.length);
    expect(out.observations).toHaveLength(places.length);
  });
});
