import { drainUnread } from "@openconditions/ingest-framework";
import { describe, expect, test } from "vitest";
import { camerasDomain } from "../descriptor.js";
import { parseQuebecCameras } from "../formats/quebec-cameras.js";
import { catalogFeed, fixture, parseContext } from "./helpers/cameras-feed.js";
import { sealFailures } from "./helpers/seal.js";

const feed = () => catalogFeed("ca-qc-mtmd-cameras");
const captured = () => JSON.parse(fixture("ca-qc-mtmd.json").toString());
const parse = (body = captured()) =>
  parseQuebecCameras(
    feed(),
    { main: [Buffer.from(JSON.stringify(body))] },
    parseContext("2026-11-07T12:00:00Z", 86400),
  );

describe("Québec metadata inventory", () => {
  test("seals bilingual metadata with exact source geometry, road and external view link", () => {
    const out = parse();
    expect(sealFailures(out.features)).toEqual([]);
    expect(out.observations).toEqual([]);
    const camera = out.features[0]!;
    expect(camera).toMatchObject({
      id: "oc:feature:ca-qc-mtmd-cameras:3998",
      location: {
        geometry: { coordinates: [-71.35488, 46.78853] },
        geometryOrigin: "source",
        roads: [{ ref: "540" }],
      },
      provenance: { recordId: "3998", sourceFormat: "quebec-cameras" },
      description: [
        { lang: "fr", text: captured().features[0].properties.DescriptionLocalisationFr },
        { lang: "en", text: captured().features[0].properties.DescriptionLocalisationEn },
      ],
      details: {
        detailUrl: "https://www.quebec511.info/Carte/Fenetres/FenetreVideo.html?id=3998",
        imageRedistribution: "unknown",
      },
      components: [
        {
          key: "0",
          details: {
            detailUrl: "https://www.quebec511.info/Carte/Fenetres/FenetreVideo.html?id=3998",
            imageRedistribution: "unknown",
          },
        },
      ],
    });
    expect(camera).not.toHaveProperty("images");
    expect(camera["details"]).not.toHaveProperty("playerEmbedUrl");
    expect(camera).not.toHaveProperty("phenomenonTime");
    const reversed = captured();
    reversed.features.reverse();
    expect(parse(reversed).features.reverse()).toEqual(out.features);
  });
  test("a camera that cannot be read leaves the others", () => {
    const body = captured();
    delete body.features[0].properties.IDEcamera;
    body.features[1].geometry.coordinates = [200, 46];
    const { features } = parse(body);
    expect(features).toHaveLength(body.features.length - 2);
    expect(drainUnread(feed().id)).toMatchObject({
      entries: 2,
      unnamed: 1,
      ids: [`oc:feature:ca-qc-mtmd-cameras:${body.features[1].properties.IDEcamera}`],
      expiresAt: (features[0]?.["freshness"] as { expiresAt: string } | undefined)?.expiresAt,
    });
  });
  test.each(["duplicate", "truncated", "empty"])("fails closed for %s", (kind) => {
    const body = captured();
    if (kind === "duplicate")
      body.features[1].properties.IDEcamera = body.features[0].properties.IDEcamera;
    if (kind === "truncated") body.features.pop();
    if (kind === "empty") {
      body.features = [];
      body.numberMatched = 0;
    }
    expect(() => parse(body)).toThrow();
  });
  test("optional text remains absent", () => {
    const body = captured();
    body.features[0].properties = { IDEcamera: "3998" };
    const camera = parse(body).features[0]!;
    expect(camera).not.toHaveProperty("name");
    expect(camera).not.toHaveProperty("description");
    expect(camera["location"]).not.toHaveProperty("roads");
    expect(sealFailures([camera])).toEqual([]);
  });
});

test("catalogue policy enforces metadata-only, daily and explicit count/CRS acquisition", () => {
  const valid = feed();
  expect(camerasDomain.lintFeed?.(valid)).toEqual([]);
  const main = valid.endpoints["main"]!;
  const metadataOnly =
    "Québec inventory must remain metadata-only with unknown image rights and no imageHosts";
  const lint = (change: Partial<typeof valid>) => camerasDomain.lintFeed?.({ ...valid, ...change });
  expect(lint({ cameras: { ...valid.cameras, imageRedistribution: "allowed" } })).toEqual([
    metadataOnly,
  ]);
  expect(lint({ cameras: { ...valid.cameras, imageHosts: ["example.com"] } })).toEqual([
    metadataOnly,
  ]);
  expect(lint({ snapshot: { completeness: "complete", recordsPath: "features" } })).toEqual([
    "Québec inventory requires whole-collection count agreement",
  ]);
  expect(lint({ endpoints: { main: { ...main, cadenceSec: 300 } } })).toEqual([
    "Québec inventory polls at most daily",
  ]);
  expect(lint({ endpoints: { main: { ...main, url: "https://example.com/cameras" } } })).toEqual([
    "Québec inventory requires explicit EPSG:4326 acquisition",
  ]);
  expect(lint({ layout: {} })).toEqual(["format quebec-cameras reads no layout block"]);
  expect(lint({ cameras: { ...valid.cameras, id: "IDEcamera" } })).toEqual([
    "format quebec-cameras reads no cameras mapping: id",
  ]);
});
