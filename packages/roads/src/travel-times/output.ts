import { observationId, sourceRecordId } from "@openconditions/model";
import type { FlowOutput } from "@openconditions/road-network";
import type { LineString } from "geojson";

import { provenanceOf } from "../sites/assemble.js";
import type { SourceDescriptor } from "../types.js";
import {
  createTravelTimeReadingsParser,
  TRAVEL_TIME_METHOD,
  type TravelTimeContext,
  type TravelTimeReading,
} from "./readings.js";
import type { TravelTimeRoutes } from "./routes.js";

type Draft = Record<string, unknown>;

function lineString(line: Float64Array): LineString {
  const coordinates: [number, number][] = [];
  for (let i = 0; i + 1 < line.length; i += 2)
    coordinates.push([line[i] as number, line[i + 1] as number]);
  return { type: "LineString", coordinates };
}

function measurementOf(time: NonNullable<TravelTimeReading["time"]>, lengthM: number): Draft {
  const { durationSec: _duration, expectedSec, ...scores } = time;
  return {
    method: TRAVEL_TIME_METHOD,
    routeLength: { value: lengthM, unit: "m" },
    ...(expectedSec !== undefined ? { expected: { value: expectedSec, unit: "s" } } : {}),
    ...scores,
  };
}

/**
 * Turns one poll into `travel_time_route` features and a `traffic.travel_time`
 * reading for each: the time, or `unknown` where there is none, so a time
 * never outlives the poll that no longer states it.
 */
function travelTimeOutput(
  table: TravelTimeRoutes,
  readings: ReadonlyMap<string, TravelTimeReading>,
  opts: { source: SourceDescriptor; format: string; now: string },
): FlowOutput {
  const { source, format } = opts;
  const freshness = { fetchedAt: new Date(opts.now).toISOString() };
  const features: Draft[] = [];
  const observations: Draft[] = [];
  for (const [id, route] of table.routes) {
    const { startCarriageway, endCarriageway } = route;
    const carriageways = new Set([startCarriageway, endCarriageway].filter((c) => c !== undefined));
    const location = {
      geometry: lineString(route.line),
      extent: "linear",
      geometryOrigin: "site_table",
      fuzziness: "exact",
      ...(carriageways.size > 0
        ? { roads: [...carriageways].map((carriageway) => ({ carriageway })) }
        : {}),
    };
    const provenance = {
      ...provenanceOf(source, format, id),
      recordVersion: route.version,
    };
    const featureId = sourceRecordId("feature", source.id, id);
    features.push({
      id: featureId,
      class: "feature",
      kind: "travel_time_route",
      temporality: "static",
      ...(route.name !== undefined
        ? { name: [{ lang: route.nameLang ?? "und", text: route.name }] }
        : {}),
      lifecycle: "operational",
      location,
      provenance: {
        ...provenance,
        ...(route.versionTime !== undefined ? { sourceUpdatedAt: route.versionTime } : {}),
      },
      freshness,
      details: {
        kind: "travel_time_route",
        v: 1,
        length: { value: route.lengthM, unit: "m" },
        equipment: "probe",
        ...(startCarriageway !== undefined ? { startCarriageway } : {}),
        ...(endCarriageway !== undefined ? { endCarriageway } : {}),
      },
    });
    const reading = readings.get(id);
    if (reading === undefined) continue;
    const { time } = reading;
    const draft: Draft = {
      class: "observation",
      kind: "observation",
      temporality: "live",
      location,
      provenance,
      freshness,
      subject: { kind: "feature", featureId },
      phenomenonTime: {
        start: new Date(reading.start).toISOString(),
        end: new Date(reading.end).toISOString(),
      },
      property: "traffic.travel_time",
      result:
        time === undefined
          ? { type: "unknown" }
          : { type: "quantity", value: time.durationSec, unit: "s" },
      aggregation: "mean",
      ...(time !== undefined ? { measurement: measurementOf(time, route.lengthM) } : {}),
      ...(reading.dataError ? { quality: { dataError: true } } : {}),
    };
    observations.push({ id: observationId(source.id, draft as never), ...draft });
  }
  // The table defines every route the source has, so one it dropped is withdrawn.
  return { features, observations, situations: [], featuresComplete: true };
}

/**
 * A streaming reader of one document of journey times: write it in chunks of
 * its UTF-8 bytes, then close. Either throws when the document cannot be read
 * whole, which must never pass for routes without a time.
 */
export function travelTimeReader(
  source: SourceDescriptor,
  format: string,
  table: TravelTimeRoutes,
  ctx: TravelTimeContext,
): { write(chunk: Uint8Array): void; close(): FlowOutput } {
  const parser = createTravelTimeReadingsParser(source.id, table, ctx);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return {
    write: (chunk) => parser.write(decoder.decode(chunk, { stream: true })),
    close: () => {
      const tail = decoder.decode();
      if (tail !== "") parser.write(tail);
      return travelTimeOutput(table, parser.close(), { source, format, now: ctx.now });
    },
  };
}
