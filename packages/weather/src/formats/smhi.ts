import { isDeepStrictEqual } from "node:util";
import {
  accountFor,
  emptyParseOutput,
  type FeedPayloads,
  latestStated,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  type StatusIndex,
  type StatusOutput,
  type StatusSubject,
} from "@openconditions/ingest-framework/importer";
import type { WeatherReaderFeed } from "../feed-schema.js";
import { isRecord, jsonOf, lonLat, utcInstant } from "../records.js";
import { reading, stationDraft } from "../station.js";
import { SMHI_PARAMETERS } from "./smhi-parameters.js";

type Obj = Record<string, unknown>;
interface Subject extends StatusSubject {
  point: readonly [number, number];
  channels: string[];
  from: Record<string, number>;
}
const epoch = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= -62167219200000 && v <= 253402300799999;
const keyOf = (v: unknown): string => {
  if (typeof v !== "string" || !/^\d+$/.test(v)) throw new Error("SMHI invalid stable key");
  return v;
};
function envelopes(bodies: readonly Buffer[], status: boolean): Map<string, Obj> {
  const docs = new Map<string, Obj>();
  for (const body of bodies) {
    const doc = jsonOf(body, "SMHI envelope");
    if (!isRecord(doc)) throw new Error("SMHI invalid envelope");
    const parameter = status ? doc["parameter"] : doc;
    if (!isRecord(parameter)) throw new Error("SMHI missing parameter");
    const key = keyOf(parameter["key"]);
    const spec = SMHI_PARAMETERS.find((p) => p.key === key);
    if (
      !spec ||
      docs.has(key) ||
      parameter["unit"] !== spec.wireUnit ||
      !Array.isArray(doc["station"]) ||
      !epoch(doc["updated"])
    )
      throw new Error("SMHI unknown/duplicate parameter, unit or envelope");
    if (status) {
      const period = doc["period"];
      if (
        !isRecord(period) ||
        period["key"] !== "latest-hour" ||
        !epoch(period["from"]) ||
        !epoch(period["to"]) ||
        period["from"] > period["to"]
      )
        throw new Error("SMHI invalid period");
    } else if (doc["valueType"] !== "SAMPLING") throw new Error("SMHI unsupported value type");
    docs.set(key, doc);
    accountFor(body);
  }
  if (docs.size !== SMHI_PARAMETERS.length) throw new Error("SMHI requires all eight parameters");
  return docs;
}
function stations(doc: Obj): Map<string, Obj> {
  const result = new Map<string, Obj>();
  for (const s of doc["station"] as unknown[]) {
    if (!isRecord(s)) throw new Error("SMHI invalid station");
    const key = keyOf(s["key"]);
    if (result.has(key)) throw new Error("SMHI duplicate station");
    result.set(key, s);
  }
  return result;
}
function readings(
  feed: WeatherReaderFeed,
  docs: Map<string, Obj>,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  const observations = [];
  const rejected = 0;
  const reject = () => {
    recordSkipped(feed.id, "unknown_value");
  };
  const now = Date.parse(ctx.fetchedAt);
  const latest = latestStated(ctx.fetchedAt);
  for (const spec of SMHI_PARAMETERS) {
    const doc = docs.get(spec.key);
    if (doc === undefined) throw new Error("SMHI requires all eight parameters");
    if ((doc["updated"] as number) > latest) throw new Error("SMHI future source clock");
    const period = doc["period"] as Obj;
    for (const [id, s] of stations(doc)) {
      if (s["measuringStations"] !== "CORE") continue;
      const subject = index.get(id)?.[0] as Subject | undefined;
      if (!subject?.channels.includes(spec.key)) {
        if (s["value"] !== null && JSON.stringify(s["value"]) !== "[]") reject();
        continue;
      }
      const point = lonLat(s["longitude"], s["latitude"]);
      if (!point || point[0] !== subject.point[0] || point[1] !== subject.point[1])
        throw new Error("SMHI position changed: refresh metadata before publishing");
      const values = s["value"];
      if (values === null) continue;
      if (!Array.isArray(values)) throw new Error("SMHI invalid values envelope");
      const usable = new Map<number, Obj>();
      const channelFrom = subject.from[spec.key];
      for (const v of values) {
        if (
          !isRecord(v) ||
          !epoch(v["date"]) ||
          v["date"] > latest ||
          v["date"] > (doc["updated"] as number) ||
          (channelFrom !== undefined && v["date"] < channelFrom) ||
          !epoch(s["from"]) ||
          !epoch(s["to"]) ||
          v["date"] < s["from"] ||
          v["date"] > s["to"] ||
          v["date"] < (period["from"] as number) ||
          v["date"] > (period["to"] as number) ||
          now - v["date"] >= 3600000 ||
          typeof v["value"] !== "string" ||
          !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v["value"]) ||
          !Number.isFinite(Number(v["value"])) ||
          (v["quality"] !== "G" && v["quality"] !== "Y")
        ) {
          reject();
          continue;
        }
        const previous = usable.get(v["date"]);
        if (previous && !isDeepStrictEqual(previous, v))
          throw new Error("SMHI conflicting same-clock duplicates");
        usable.set(v["date"], v);
      }
      const date = Math.max(...usable.keys());
      const v = usable.get(date);
      if (!v) continue;
      const expiresAt = utcInstant(new Date(date + 3600_000));
      const draft = reading(feed, ctx.fetchedAt, {
        stationId: id,
        point: subject.point,
        componentKey: spec.key,
        property: spec.property,
        result: { type: "quantity", value: Number(v["value"]), unit: spec.unit },
        measuredAt: utcInstant(new Date(date)),
        expiresAt,
        aggregation: spec.aggregation,
        ...("windowSec" in spec ? { windowSec: spec.windowSec } : {}),
        ...(v["quality"] === "Y" ? { supplierCode: "Y" } : {}),
      });
      draft["validUntil"] = expiresAt;
      observations.push(draft);
    }
  }
  return { observations, rejected };
}
export function parseSmhi(
  feed: WeatherReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const sites = envelopes(payloads["sites"] ?? [], false);
  const data = envelopes(payloads["status"] ?? [], true);
  const union = new Map<
    string,
    { s: Obj; point: [number, number]; channels: string[]; from: Record<string, number> }
  >();
  for (const spec of SMHI_PARAMETERS) {
    const siteDoc = sites.get(spec.key);
    if (siteDoc === undefined) throw new Error("SMHI requires all eight parameters");
    for (const [id, s] of stations(siteDoc)) {
      if (s["active"] !== true || s["measuringStations"] !== "CORE") continue;
      const point = lonLat(s["longitude"], s["latitude"]);
      if (
        !point ||
        !epoch(s["from"]) ||
        !epoch(s["to"]) ||
        s["from"] > s["to"] ||
        s["from"] > Date.parse(ctx.fetchedAt)
      )
        throw new Error("SMHI invalid active station geometry/lifespan");
      const prev = union.get(id);
      if (prev && (prev.point[0] !== point[0] || prev.point[1] !== point[1]))
        throw new Error("SMHI incoherent station positions");
      const entry = prev ?? { s, point, channels: [], from: {} };
      entry.channels.push(spec.key);
      entry.from[spec.key] = s["from"];
      union.set(id, entry);
    }
  }
  const out = emptyParseOutput();
  const index = new Map<string, Subject[]>();
  for (const [id, { s, point, channels, from }] of [...union].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const channelSpecs = channels.flatMap((key) => {
      const spec = SMHI_PARAMETERS.find((p) => p.key === key);
      return spec === undefined ? [] : [{ key, property: spec.property }];
    });
    const draft = stationDraft(feed, ctx.fetchedAt, {
      stationId: id,
      point,
      names: typeof s["name"] === "string" ? [{ lang: "sv", text: s["name"] }] : [],
      lifecycle: "operational",
      country: "SE",
      measuredProperties: channelSpecs.map((c) => c.property),
      channels: channelSpecs,
    });
    draft["extras"] = { owner: s["owner"], measuringStations: s["measuringStations"] };
    out.features.push(draft);
    index.set(id, [{ stationId: id, point, channels, from }]);
  }
  out.statusIndex = index;
  const status = readings(feed, data, ctx, index);
  out.observations = status.observations;
  out.rejected = status.rejected;
  return out;
}
export function parseSmhiStatus(
  feed: WeatherReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  return readings(feed, envelopes(payloads["status"] ?? [], true), ctx, index);
}
