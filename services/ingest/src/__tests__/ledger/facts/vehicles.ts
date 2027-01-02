import { expect } from "vitest";
import { reading, silentOn, sourceRecord } from "../select.js";
import type { SlotFacts } from "./index.js";

const position = (lon: number, lat: number, value: Record<string, unknown> = {}) => ({
  type: "structured",
  schema: "vehicle_position",
  value: { point: { type: "Point", coordinates: [lon, lat] }, ...value },
});

export const facts: SlotFacts = {
  "vehicles/iowa-avl": [
    {
      // 75.183 miles an hour, by an epoch in milliseconds.
      record: reading("A30933", "vehicle.position"),
      expect: {
        result: position(-92.345781, 41.964352999999996, {
          bearingDeg: 90,
          speed: { value: expect.closeTo(120.995, 2), unit: "km/h" },
          routeName: "US 30 E",
          // `ACTIVE_MATERIAL` NONE.
          spreaderOn: false,
        }),
        phenomenonTime: { instant: "2026-11-09T17:25:57.494Z" },
      },
    },
    {
      // Due north is a heading of 0.
      record: reading("A34379", "vehicle.position"),
      expect: {
        result: position(-92.727348, 41.72865, {
          bearingDeg: 0,
          speed: { value: expect.closeTo(68.976, 2), unit: "km/h" },
        }),
      },
    },
    {
      record: "us-ia-iowadot-maintenance:A30933",
      expect: { kind: "service_vehicle", location: { geometry: null } },
    },
  ],
  "vehicles/digitraffic": [
    {
      record: sourceRecord("202662880"),
      expect: {
        result: position(20.874699, 69.018812, { bearingDeg: 0 }),
        phenomenonTime: { instant: "2026-10-15T06:55:01Z" },
        freshness: { expiresAt: "2026-10-15T07:05:01Z" },
      },
    },
    {
      // Ploughing with the blade down; `direction` null.
      record: sourceRecord("202663765"),
      expect: {
        result: position(28.046236, 63.244064, { activity: "plowing", plowUp: false }),
        phenomenonTime: { instant: "2026-10-15T07:00:57Z" },
      },
    },
    { record: sourceRecord("202663765"), expect: { result: { value: silentOn("bearingDeg") } } },
    {
      // Snow poles are neither ploughing nor spreading. Its trail is that of three linked trackings.
      record: sourceRecord("202663611"),
      expect: {
        result: position(26.797545, 61.383693, {
          trail: {
            type: "LineString",
            coordinates: [
              [26.803067, 61.386519],
              [26.802662, 61.386244],
              [26.800866, 61.385386],
              [26.799587, 61.384773],
              [26.79815, 61.38408],
              [26.797545, 61.383693],
            ],
          },
        }),
      },
    },
    // Four linked trackings at one place: it stood still.
    { record: sourceRecord("202663648"), expect: { result: { value: silentOn("trail") } } },
  ],
};
