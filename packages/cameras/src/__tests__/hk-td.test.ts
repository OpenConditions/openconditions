import {
  __resetSkips,
  drainSkipped,
  type FeedPayloads,
  type ParseOutput,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { catalogFeed, fixture, parseContext, value } from "./helpers/cameras-feed.js";
import { camerasReaders } from "./helpers/readers.js";
import { expectCamerasSealed } from "./helpers/seal.js";

const FETCHED = "2026-10-08T07:00:00Z";

const hkFeed = () => catalogFeed("hk-td-cameras");

const parse = (payloads: FeedPayloads): ParseOutput =>
  camerasReaders["hk-td"]!.parse(hkFeed(), payloads, parseContext(FETCHED, 86400));

const camera = (out: ParseOutput, id: string) =>
  out.features.find((f) => f["id"] === `oc:feature:hk-td-cameras:${id}`);

describe("hk-td", () => {
  beforeEach(() => __resetSkips());

  test("a camera is named in English and Traditional Chinese, with its one still", () => {
    const out = parse({
      main: [fixture("hk-td-cameras-en.xml")],
      names: [fixture("hk-td-cameras-tc.xml")],
    });
    expectCamerasSealed(out);
    expect(out.features.map((f) => f["id"])).toEqual([
      "oc:feature:hk-td-cameras:H429F",
      "oc:feature:hk-td-cameras:H210F",
      "oc:feature:hk-td-cameras:AID01101",
    ]);
    expect(camera(out, "H429F")).toMatchObject({
      type: "traffic",
      // The key the publisher appends to every description is no part of the name.
      name: [
        { lang: "en", text: "Aberdeen Praya Road near Fish Market" },
        { lang: "zh-Hant", text: "香港仔海傍道近魚市場" },
      ],
      location: {
        geometry: { coordinates: [114.1505, 22.24845] },
        admin: { country: "HK", municipality: "Southern" },
        areaDescription: [{ lang: "en", text: "Hong Kong Island" }],
      },
      // The department publishes that each snapshot is renewed every two minutes.
      details: { kind: "camera", v: 1, refreshSec: 120, imageRedistribution: "allowed" },
    });
    expect(camera(out, "H429F")?.["components"]).toEqual([
      {
        key: "0",
        kind: "camera_view",
        details: { kind: "camera_view", v: 1, imageRedistribution: "allowed" },
      },
    ]);
    expect(value(out.observations[0])).toEqual({
      v: 1,
      status: "unknown",
      imageUrl: "https://tdcctv.data.one.gov.hk/H429F.JPG",
    });
    // A camera the Chinese list does not carry keeps its English name.
    expect(camera(out, "H210F")?.["name"]).toEqual([
      { lang: "en", text: "Aberdeen Tunnel - Wan Chai Side" },
    ]);
  });

  test("without the Chinese list the cameras are named in English", () => {
    const out = parse({ main: [fixture("hk-td-cameras-en.xml")] });
    expect(camera(out, "AID01101")?.["name"]).toEqual([
      { lang: "en", text: "Aberdeen Praya Road near Abba House - Eastbound" },
    ]);
  });

  test("an image without a key is malformed, one without a position has no geometry", () => {
    const xml = Buffer.from(
      "<image-list><image><description>No key</description><latitude>22.3</latitude><longitude>114.1</longitude></image><image><key>K1</key></image></image-list>",
    );
    const out = parse({ main: [xml] });
    expect(out.features).toEqual([]);
    expect(out.rejected ?? 0).toBe(0);
    expect(drainSkipped(hkFeed().id)).toEqual({ malformed: 1, no_geometry: 1 });
  });

  test("of two keys one feature id writes alike, the first keeps it and the other is counted", () => {
    const image = (key: string, url: string) =>
      `<image><key>${key}</key><latitude>22.3</latitude><longitude>114.1</longitude><url>${url}</url></image>`;
    const xml = Buffer.from(
      `<image-list>${image("A B", "https://tdcctv.data.one.gov.hk/1.jpg")}${image("A/B", "https://tdcctv.data.one.gov.hk/2.jpg")}</image-list>`,
    );
    const out = parse({ main: [xml] });
    expect(out.features.map((f) => f["id"])).toEqual(["oc:feature:hk-td-cameras:A_B"]);
    expect(out.observations.map((o) => value(o)?.["imageUrl"])).toEqual([
      "https://tdcctv.data.one.gov.hk/1.jpg",
    ]);
    expect(drainSkipped(hkFeed().id)).toEqual({ malformed: 1 });
  });
});
