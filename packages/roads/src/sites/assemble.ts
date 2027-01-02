import { countSkipped, instantMs } from "@openconditions/ingest-framework/importer";
import { observationId, sourceRecordId } from "@openconditions/model";
import {
  CLASS_SPEED,
  type CongestionBasis,
  congestionDrafts,
  type FlowGeometry,
  type FlowOutput,
  LOS,
  OCCUPANCY,
  QUEUING_LOS,
  SPEED,
  VOLUME,
} from "@openconditions/road-network";
import type { LineString, Point } from "geojson";
import type { TimePosition } from "../feed-schema.js";
import type { FlowContext } from "../flow-output.js";
import {
  type ChannelSpec,
  type FlowReading,
  saysSomething,
  withoutGlitches,
} from "../flow-reading.js";
import { FLOW_REPORTS } from "../flow-reports.js";
import { directionFromText } from "../situation/location.js";
import type { SourceDescriptor } from "../types.js";

type Draft = Record<string, unknown>;

interface FlowFormat {
  /** Where site geometry comes from: the payload itself, or a site table or station registry. */
  geometryOrigin: "source" | "site_table";
  /** Direction strings are TMC directions (the site is located by Alert-C codes). */
  alertC?: true;
}

/** Where the sites of every flow format lie. */
const FLOW_FORMATS: Readonly<Record<string, FlowFormat>> = {
  "datex2-measured": { geometryOrigin: "site_table" },
  "datex2-elaborated": { geometryOrigin: "site_table" },
  "digitraffic-traffic-measurement": { geometryOrigin: "source" },
  "fintraffic-tms": { geometryOrigin: "site_table" },
  webtris: { geometryOrigin: "site_table" },
  "nyc-dot": { geometryOrigin: "source" },
  ohgo: { geometryOrigin: "source" },
  "trafikverket-flow": { geometryOrigin: "source" },
  "lta-speedbands": { geometryOrigin: "source" },
  "geojson-flow": { geometryOrigin: "source" },
  "bcn-trams": { geometryOrigin: "site_table" },
  bonn: { geometryOrigin: "source" },
  informo: { geometryOrigin: "source" },
  fdt: { geometryOrigin: "source", alertC: true },
  "hk-td": { geometryOrigin: "site_table" },
  miv: { geometryOrigin: "site_table" },
};

const UNITS: Record<string, string> = { [SPEED]: "km/h", [VOLUME]: "1/h", [OCCUPANCY]: "%" };

const EQUIPMENT = new Set(["loop", "radar", "camera", "bluetooth", "anpr", "probe", "unknown"]);

/** An instant that names its zone, normalised to UTC; undefined otherwise. */
export function zonedInstant(value: string | undefined): string | undefined {
  const ms = value === undefined ? undefined : instantMs(value.trim());
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

/** The poll's fetch time floored to the feed cadence: the time of a reading the source does not date. */
function pollInstant(ctx: FlowContext): string {
  const step = Math.max(1, ctx.cadenceSec) * 1000;
  return new Date(Math.floor(Date.parse(ctx.now) / step) * step).toISOString();
}

/** How much of a period lies before a time at each position in it. */
const PERIOD_BEFORE: Record<TimePosition, number> = { start: 0, middle: 0.5, end: 1 };

/** The period `at` lies in, at its start, middle or end; `at` alone when there is no period. */
function phenomenonTime(
  at: string,
  periodSec: number | undefined,
  position: TimePosition,
): { instant: string } | { start: string; end: string } {
  if (periodSec === undefined || periodSec <= 0) return { instant: at };
  const shifted = (sec: number) => new Date(Date.parse(at) + sec * 1000).toISOString();
  const before = periodSec * PERIOD_BEFORE[position];
  return { start: shifted(-before), end: shifted(periodSec - before) };
}

interface Site {
  id: string;
  first: FlowReading;
  places: (Point | LineString)[];
  /** Each of `places` as JSON: one another reading repeats is known by it. */
  placeKeys: Set<string>;
  channels: Map<string, ChannelSpec>;
}

function placesOf(g: FlowGeometry): (Point | LineString)[] {
  return g.type === "MultiLineString"
    ? g.coordinates.map((coordinates) => ({ type: "LineString", coordinates }) as LineString)
    : [g];
}

/** Where a site is: its lines where it has any, else the first of its points. */
function geometryOf(places: readonly (Point | LineString)[]): FlowGeometry {
  const lines = places.filter((place): place is LineString => place.type === "LineString");
  const [only] = lines.length > 0 ? lines : places;
  return only !== undefined && lines.length < 2
    ? only
    : { type: "MultiLineString", coordinates: lines.map(({ coordinates }) => coordinates) };
}

const featureIdOf = (source: SourceDescriptor, site: string) =>
  sourceRecordId("feature", source.id, site);

export function provenanceOf(source: SourceDescriptor, format: string, recordId: string) {
  return {
    origin: "feed",
    sourceId: source.id,
    sourceFormat: format,
    accessMode: source.accessMode ?? "bulk",
    recordId,
    attribution: {
      provider: source.attribution,
      license: source.license,
      ...(source.licenseUrl ? { licenseUrl: source.licenseUrl } : {}),
    },
    privacy: { class: "authoritative" },
  };
}

function componentOf(spec: ChannelSpec): Draft {
  return {
    key: spec.key,
    kind: "sensor_channel",
    details: {
      kind: "sensor_channel",
      v: 1,
      ...(/^\d+$/.test(spec.key) ? { index: Number(spec.key) } : {}),
      ...(spec.lane !== undefined ? { lane: { index: spec.lane } } : {}),
      ...(spec.direction !== undefined ? { direction: spec.direction } : {}),
      ...(spec.vehicleClass !== undefined ? { vehicleClass: spec.vehicleClass } : {}),
      property: spec.property,
    },
  };
}

/**
 * Turns one poll's flow readings into `measurement_site` features, their
 * `traffic.*` readings and the congestion situations derived from them. A
 * site is the feature; its lanes and vehicle classes are `sensor_channel`
 * components with readings of their own. A site whose geometry the source
 * splits into several lines is one feature with a multi-line geometry, and
 * its identical readings collapse into one observation. Level of service is
 * a reading only when the source states it; a level computed from speed and
 * free-flow speed stays on the speed's baseline. A reading the source does
 * not date in a zone is dated by the poll. Values no traffic has are left out of
 * every format's readings here, and a record that says nothing else is counted
 * as malformed.
 */
export function flowOutput(
  readings: readonly FlowReading[],
  opts: { source: SourceDescriptor; format: string; ctx: FlowContext },
): FlowOutput {
  const { source, format: formatCode, ctx } = opts;
  const format = FLOW_FORMATS[formatCode];
  const properties = FLOW_REPORTS[formatCode]?.properties;
  if (format === undefined || properties === undefined)
    throw new TypeError(`flow format ${formatCode} is not registered`);
  const polled = pollInstant(ctx);
  const fetchedAt = new Date(Date.parse(ctx.now)).toISOString();

  const said = readings.filter(saysSomething);
  const kept = said.map(withoutGlitches).filter(saysSomething);
  countSkipped(source.id, "malformed", said.length - kept.length);
  const sites = new Map<string, Site>();
  for (const r of kept) {
    const site: Site = sites.get(r.site) ?? {
      id: r.site,
      first: r,
      places: [],
      placeKeys: new Set(),
      channels: new Map(),
    };
    sites.set(r.site, site);
    for (const place of placesOf(r.geometry)) {
      const key = JSON.stringify(place);
      if (site.placeKeys.has(key)) continue;
      site.placeKeys.add(key);
      site.places.push(place);
    }
    for (const spec of [...(r.declaredChannels ?? []), ...(r.channels ?? [])]) {
      if (!site.channels.has(spec.key)) {
        site.channels.set(spec.key, {
          key: spec.key,
          property: spec.property,
          ...(spec.lane !== undefined ? { lane: spec.lane } : {}),
          ...(spec.vehicleClass !== undefined ? { vehicleClass: spec.vehicleClass } : {}),
          ...(spec.direction !== undefined ? { direction: spec.direction } : {}),
        });
      }
    }
  }

  const features: Draft[] = [];
  const locations = new Map<string, Draft>();
  for (const site of sites.values()) {
    const { first } = site;
    const geometry = geometryOf(site.places);
    const direction = first.directionRef ?? directionFromText(first.direction, !!format.alertC);
    const location = {
      geometry,
      extent: geometry.type === "Point" ? "point" : "linear",
      geometryOrigin: format.geometryOrigin,
      fuzziness: "exact",
      ...(direction !== undefined ? { direction } : {}),
      ...(first.road && { roads: [first.road] }),
    };
    locations.set(site.id, location);
    features.push({
      id: featureIdOf(source, site.id),
      class: "feature",
      kind: "measurement_site",
      type: "traffic",
      temporality: "static",
      ...(first.name ? { name: [{ lang: first.nameLang ?? "und", text: first.name }] } : {}),
      // A site that delivers readings is in operation.
      lifecycle: "operational",
      location,
      provenance: provenanceOf(source, formatCode, site.id),
      freshness: { fetchedAt },
      ...(site.channels.size > 0
        ? { components: [...site.channels.values()].map(componentOf) }
        : {}),
      details: {
        kind: "measurement_site",
        v: 1,
        ...(first.equipment !== undefined && EQUIPMENT.has(first.equipment)
          ? { equipment: first.equipment }
          : {}),
        ...(first.laneCount !== undefined ? { laneCount: first.laneCount } : {}),
        measuredProperties: properties,
      },
    });
  }

  const observations = new Map<string, Draft>();
  const congestion: CongestionBasis[] = [];
  for (const r of kept) {
    const stated = zonedInstant(r.at);
    const at = stated ?? polled;
    // The poll that dates an undated reading comes after its period.
    const timePosition = (stated !== undefined ? r.timePosition : undefined) ?? "end";
    const location = locations.get(r.site);
    if (!location) continue;
    const featureId = featureIdOf(source, r.site);
    const add = (
      property: string,
      result: Draft,
      extra: { componentKey?: string; periodSec?: number; quality?: Draft; baseline?: Draft } = {},
    ) => {
      const { componentKey, quality, baseline } = extra;
      const periodSec = extra.periodSec ?? r.periodSec;
      const draft: Draft = {
        class: "observation",
        kind: "observation",
        temporality: "live",
        location,
        provenance: provenanceOf(
          source,
          formatCode,
          componentKey === undefined ? r.site : `${r.site}/${componentKey}`,
        ),
        freshness: { fetchedAt },
        subject: {
          kind: "feature",
          featureId,
          ...(componentKey !== undefined ? { componentKey } : {}),
        },
        phenomenonTime: phenomenonTime(at, periodSec, timePosition),
        property,
        result,
        aggregation: property === LOS ? "instantaneous" : "mean",
        ...(quality !== undefined && Object.keys(quality).length > 0 ? { quality } : {}),
        ...(baseline !== undefined ? { baseline } : {}),
      };
      const id = observationId(source.id, draft as never);
      observations.set(id, { id, ...draft });
    };
    const quantity = (property: string, value: number) => {
      const unit = UNITS[property];
      if (unit === undefined) throw new Error(`unknown quantity property: ${property}`);
      return {
        type: "quantity",
        value,
        unit,
      };
    };

    if (r.speedKph !== undefined) {
      add(SPEED, quantity(SPEED, r.speedKph), {
        quality: {
          ...(r.sampleCount !== undefined ? { sampleCount: r.sampleCount } : {}),
          ...(r.confidence !== undefined ? { confidence: r.confidence } : {}),
        },
        ...(r.freeFlowKph !== undefined
          ? {
              baseline: {
                freeFlow: { value: r.freeFlowKph, unit: "km/h" },
                source: r.freeFlowSource ?? "native",
                ...(r.speedRatio !== undefined ? { ratio: r.speedRatio } : {}),
                ...(r.losDerived ? { los: r.los } : {}),
              },
            }
          : {}),
      });
    }
    if (r.volume !== undefined) add(VOLUME, quantity(VOLUME, r.volume));
    if (r.occupancy !== undefined) add(OCCUPANCY, quantity(OCCUPANCY, r.occupancy));
    if (r.sensorDown || (r.los !== "unknown" && !r.losDerived)) {
      add(LOS, { type: "category", value: r.los, vocabulary: "los" });
    }
    if (r.classSpeeds !== undefined && Object.keys(r.classSpeeds).length > 0) {
      add(CLASS_SPEED, { type: "vector", values: r.classSpeeds, unit: "km/h" });
    }
    for (const c of r.channels ?? []) {
      add(c.property, quantity(c.property, c.value), {
        componentKey: c.key,
        ...(c.periodSec !== undefined ? { periodSec: c.periodSec } : {}),
        quality: c.sampleCount !== undefined ? { sampleCount: c.sampleCount } : {},
      });
    }
    if (QUEUING_LOS.has(r.los)) {
      const time = phenomenonTime(at, r.periodSec, timePosition);
      const direction = r.directionRef ?? directionFromText(r.direction, false);
      congestion.push({
        site: r.site,
        ...(r.line !== undefined ? { line: r.line } : {}),
        geometry: r.geometry,
        at: "end" in time ? time.end : time.instant,
        los: r.los,
        fetchedAt,
        ...(r.freeFlowSource !== undefined ? { freeFlowSource: r.freeFlowSource } : {}),
        ...(direction !== undefined ? { direction } : {}),
      });
    }
  }

  return {
    features,
    observations: [...observations.values()],
    situations: congestionDrafts(congestion, { source, format: formatCode }),
  };
}
