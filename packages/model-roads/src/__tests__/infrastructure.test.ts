import { type LinkableFeature, proposeLink } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { CAMERA_SOURCE_FORMATS } from "../module.js";
import { draftsFor, expectValid, registry } from "./network-drafts.js";

const { feature, observation } = draftsFor({
  sourceId: "nl-ndw-vms",
  coordinates: [5.89, 51.97],
  attribution: { provider: "NDW", license: "CC0-1.0" },
  fetchedAt: "2026-09-19T16:05:00Z",
  observedAt: "2026-09-19T15:57:16Z",
});

const sign = feature(
  "vms",
  "VMS-1",
  { mounting: "roadside" },
  {
    type: "matrix",
    components: [
      { key: "1", kind: "sign_face", details: { kind: "sign_face", v: 1, vmsIndex: 1 } },
    ],
  },
);

function reading(property: string, result: unknown, componentKey?: string) {
  return observation({ id: sign.id, componentKey }, property, result);
}

describe("roads infrastructure", () => {
  it("registers signs, cameras and measurement sites as field devices", () => {
    for (const code of ["vms", "camera", "measurement_site"]) {
      expect(registry.kind("feature", code)?.traits).toContain("field_device");
    }
    expect(registry.kind("feature", "measurement_site")?.components).toEqual(["sensor_channel"]);
  });

  it("validates a sign with its faces and what a face shows", () => {
    expectValid(sign);
    const display = reading(
      "vms.display",
      {
        type: "structured",
        schema: "vms_display",
        v: 1,
        value: {
          v: 1,
          workingStatus: "in_service",
          messages: [
            { index: 0, text: [{ page: 1, lines: [[{ lang: "nl", text: "Rij MONO" }]] }] },
            { index: 1, graphic: { mediaType: "image/png" } },
          ],
        },
      },
      "1",
    );
    expect(display.subject).toEqual({
      kind: "feature",
      featureId: "oc:feature:nl-ndw-vms:VMS-1",
      componentKey: "1",
    });
    expectValid(display);
  });

  it("closes the device status to its vocabulary", () => {
    const ok = reading("device.status", {
      type: "category",
      value: "ok",
      vocabulary: "device_status",
    });
    expectValid(ok);
    const bad = reading("device.status", {
      type: "category",
      value: "broken",
      vocabulary: "device_status",
    });
    expect(registry.validateDraft(bad)).toMatchObject({ ok: false });
  });

  it("requires a camera to say what its image licence allows", () => {
    const camera = feature("camera", "CAM-1", {}, { type: "traffic" });
    expect(registry.validateDraft(camera)).toMatchObject({ ok: false });
    expectValid({
      ...camera,
      details: { kind: "camera", v: 1, imageRedistribution: "link_only" },
    });
  });

  it("writes sign displays and camera images once per change and keeps no history of them", () => {
    for (const code of ["vms.display", "camera.image"]) {
      expect(registry.property(code)?.retention).toEqual({ changeOnly: true, latestOnly: true });
    }
  });

  it("roads contributes the camera formats once", () => {
    const formats = registry.vocabulary("source_format")?.values ?? [];
    for (const id of [
      "windy",
      "tfl",
      "nps",
      "tripcheck",
      "digitraffic",
      "ibi511",
      "trafikverket",
      "hk-td",
    ]) {
      expect(formats.filter((f) => f === id)).toHaveLength(1);
    }
    expect([...CAMERA_SOURCE_FORMATS]).toEqual([
      "windy",
      "tfl",
      "nps",
      "tripcheck",
      "cars-cctv",
      "quebec-cameras",
    ]);
  });

  it("two cameras of one feed never link; an OSM webcam at the pole does", () => {
    const rules = registry.kind("feature", "camera")?.linking;
    const cam = (
      id: string,
      lat: number,
      source: string,
      ids: { scheme: string; id: string; authority?: string }[],
    ) =>
      ({
        id,
        kind: "camera",
        type: "traffic",
        externalIds: ids,
        location: {
          geometry: { type: "Point", coordinates: [25.0, lat] },
          fuzziness: "exact",
        },
        provenance: { sourceId: source },
      }) as LinkableFeature;
    const provider = (id: string) => ({
      scheme: "provider",
      id,
      authority: "fi-digitraffic-cameras",
    });
    const a = cam("oc:feature:fi-digitraffic-cameras:C1", 60.0, "fi-digitraffic-cameras", [
      provider("C1"),
    ]);
    const b = cam("oc:feature:fi-digitraffic-cameras:C2", 60.000045, "fi-digitraffic-cameras", [
      provider("C2"),
    ]);
    expect(proposeLink(a, b, rules)).toBeUndefined();
    const osm = cam("oc:feature:osm-cameras:node8", 60.00007, "osm-cameras", [
      { scheme: "osm:node", id: "8" },
    ]);
    expect(proposeLink(a, osm, rules)?.status).toBe("accepted");
  });

  it("a webcam whose kind of view no one stated links with a typed camera; two typed ones must agree", () => {
    const rules = registry.kind("feature", "camera")?.linking;
    expect(rules?.typeCompatible?.("other", "weather")).toBe(true);
    expect(rules?.typeCompatible?.("traffic", "other")).toBe(true);
    expect(rules?.typeCompatible?.("weather", "weather")).toBe(true);
    expect(rules?.typeCompatible?.("weather", "traffic")).toBe(false);
  });
});

describe("traffic retention", () => {
  const retention = (code: string) => registry.property(code)?.retention;

  it("keeps a raw day of site speeds for the rollup and every other traffic reading latest-only", () => {
    expect(retention("traffic.speed")).toEqual({
      rawDays: 1,
      componentHistory: false,
      rollup: { period: "hourly", histogram: { binWidth: 2 } },
    });
    for (const code of ["traffic.volume", "traffic.occupancy", "traffic.vehicle_class_speed"]) {
      expect(retention(code)).toEqual({ latestOnly: true });
    }
    expect(retention("traffic.los")).toEqual({ changeOnly: true, latestOnly: true });
  });
});
