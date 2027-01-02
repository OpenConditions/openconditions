import {
  accountFor,
  emptyParseOutput,
  type FeedPayloads,
  jsonOf,
  keptUntil,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import { cameraDraft } from "../camera.js";
import type { CamerasReaderFeed } from "../feed-schema.js";
import { cameraFeatureId, isRecord } from "../records.js";

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Québec camera object");
  return value as Record<string, unknown>;
}

/** The WFS inventory licenses metadata and link values, not linked player content. */
export function parseQuebecCameras(
  feed: CamerasReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const bodies = payloads["main"] ?? [];
  const [body] = bodies;
  if (bodies.length !== 1 || body === undefined)
    throw new Error("Québec cameras require one complete EPSG:4326 export");
  const collection = object(jsonOf(body, "the camera list"));
  const rows = collection["features"];
  if (
    collection["type"] !== "FeatureCollection" ||
    !Array.isArray(rows) ||
    rows.length === 0 ||
    collection["numberMatched"] !== rows.length
  )
    throw new Error("Incomplete Québec camera inventory");
  accountFor(body);
  const out = emptyParseOutput();
  const seen = new Set<string>();
  const expiresAt = new Date(
    Date.parse(ctx.fetchedAt) + feed.freshnessWindowSec * 1000,
  ).toISOString();
  keptUntil(feed.id, expiresAt);
  for (const row of rows) {
    const feature = object(row);
    const p = object(feature["properties"]);
    const text = (key: string) =>
      typeof p[key] === "string" && p[key].trim() !== "" ? p[key].trim() : undefined;
    const id = text("IDEcamera");
    if (id === undefined || !/^\d+$/.test(id)) {
      recordSkipped(feed.id, "malformed");
      continue;
    }
    if (seen.has(id)) throw new Error("Duplicate Québec camera identity");
    seen.add(id);
    const geometry = isRecord(feature["geometry"]) ? feature["geometry"] : {};
    const point = geometry["coordinates"];
    if (
      feature["type"] !== "Feature" ||
      geometry["type"] !== "Point" ||
      !Array.isArray(point) ||
      point.length !== 2 ||
      !point.every((n) => typeof n === "number" && Number.isFinite(n)) ||
      Math.abs(point[0]) > 180 ||
      Math.abs(point[1]) > 90
    ) {
      recordUnread(feed.id, "malformed", cameraFeatureId(feed, id));
      continue;
    }
    const descriptionFields: readonly (readonly [string, string])[] = [
      ["fr", "DescriptionLocalisationFr"],
      ["en", "DescriptionLocalisationEn"],
    ];
    const description = descriptionFields.flatMap(([lang, key]) => {
      const value = text(key);
      return value === undefined ? [] : [{ lang, text: value }];
    });
    // Five digits with leading zeros: autoroute 540 is written 00540.
    const road = text("NumeroRoute")?.replace(/^0+(?=\d)/, "");
    const draft = cameraDraft(
      feed,
      { fetchedAt: ctx.fetchedAt, out },
      {
        cameraId: id,
        point: [point[0], point[1]],
        names: description,
        description,
        type: "traffic",
        ...(road === undefined ? {} : { road: { ref: road } }),
        admin: { country: "CA", subdivision: "CA-QC" },
        detailUrl: text("URL_FLUX_DONNEE"),
        imageRedistribution: "unknown",
        views: [],
      },
    );
    draft["freshness"] = { fetchedAt: ctx.fetchedAt, expiresAt };
    out.features.push(draft);
  }
  return out;
}
