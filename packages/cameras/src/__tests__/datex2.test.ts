import { drainSkipped, type ParseOutput } from "@openconditions/ingest-framework";
import { describe, expect, test } from "vitest";
import {
  catalogFeed,
  dgtCapture,
  parseContext,
  value,
  viewDetails,
} from "./helpers/cameras-feed.js";
import { camerasReaders } from "./helpers/readers.js";
import { expectCamerasSealed } from "./helpers/seal.js";

const FETCHED = "2026-10-08T07:00:00Z";

const dgtFeed = () => catalogFeed("es-dgt-cameras");

const parse = (body: Buffer = dgtCapture()): ParseOutput =>
  camerasReaders["datex2"]!.parse(dgtFeed(), { main: [body] }, parseContext(FETCHED, 3600));

const camera = (out: ParseOutput, id: string) =>
  out.features.find((f) => f["id"] === `oc:feature:es-dgt-cameras:${id}`);

describe("datex2", () => {
  test("a DGT camera looks along its road reference, named for its road and destination", () => {
    const out = parse();
    expectCamerasSealed(out);
    expect(out.features.map((f) => f["id"])).toEqual([
      "oc:feature:es-dgt-cameras:176130",
      "oc:feature:es-dgt-cameras:2",
      "oc:feature:es-dgt-cameras:167979",
    ]);
    const burgos = camera(out, "176130");
    expect(burgos).toMatchObject({
      type: "traffic",
      name: [{ lang: "es", text: "A-62 → BURGOS" }],
      location: {
        geometry: { coordinates: [-3.9403, 42.2624] },
        roads: [{ ref: "A-62", kmFrom: 25.3 }],
        admin: { country: "ES", subdivision: "ES-BU" },
      },
      details: { kind: "camera", v: 1, imageRedistribution: "unknown" },
    });
    expect(viewDetails(burgos)).toEqual({
      kind: "camera_view",
      v: 1,
      direction: { value: "negative", basis: "road_reference", toward: "BURGOS" },
      imageRedistribution: "unknown",
    });
    expect(value(out.observations[0])).toEqual({
      v: 1,
      status: "unknown",
      imageUrl: "https://etraffic.dgt.es/camarasEtraffic/176130.jpg",
    });
    // The device's update time dates its record, not its image.
    expect(out.observations[0]).toMatchObject({ phenomenonTime: { instant: FETCHED } });
  });

  test("a province is its ISO 3166-2 code however its name is written; another is left out and counted", () => {
    drainSkipped("es-dgt-cameras");
    const placedIn = (province: string) => {
      const xml = dgtCapture().toString("utf8");
      const out = parse(Buffer.from(xml.replace("province>BURGOS<", `province>${province}<`)));
      const location = camera(out, "176130")?.["location"] as
        | { admin: { subdivision?: string } }
        | undefined;
      return location?.admin.subdivision;
    };
    expect(placedIn("Las Palmas")).toBe("ES-GC");
    expect(placedIn("Santa Cruz de Tenerife")).toBe("ES-TF");
    expect(placedIn("Rioja, La")).toBe("ES-LO");
    expect(placedIn("\u00c1VILA")).toBe("ES-AV");
    expect(drainSkipped("es-dgt-cameras")).toEqual({});
    expect(placedIn("Andorra")).toBeUndefined();
    expect(drainSkipped("es-dgt-cameras")).toEqual({ unknown_value: 1 });
  });

  test("a device without a destination is named for its road; both ways stay both", () => {
    const out = parse();
    const both = camera(out, "167979");
    expect(both?.["name"]).toEqual([{ lang: "es", text: "AP-6" }]);
    expect(viewDetails(both)?.["direction"]).toEqual({ value: "both", basis: "road_reference" });
  });
});
