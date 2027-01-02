import { isXmlObject, parseXmlDocument, xmlNodeToArray, xmlText } from "@openconditions/datex2";
import {
  accountFor,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import type { LocalizedText } from "@openconditions/model";
import { cameraDraft, type DraftContext, imageReading, imageRedistributionOf } from "../camera.js";
import type { CamerasReaderFeed } from "../feed-schema.js";
import { cameraFeatureId, clean, lonLat, positionSkip } from "../records.js";

interface Image {
  /** Absent for an entry that names no camera. */
  key?: string;
  /** The territory's part (`Hong Kong Island`, `Kowloon`, `New Territories`) and the district in it. */
  region?: string;
  district?: string;
  description?: string;
  latitude?: string;
  longitude?: string;
  url?: string;
}

/** The `<image>` entries of a camera list; one that is no element reads as an entry without a key. */
function imagesOf(body: Buffer): Image[] {
  const doc = parseXmlDocument(body);
  const list = doc["image-list"];
  if (!isXmlObject(list)) throw new Error("the camera list has no image-list root");
  accountFor(body);
  return xmlNodeToArray(list["image"]).map((image): Image => {
    if (!isXmlObject(image)) return {};
    const field = (name: string) => clean(xmlText(image[name]));
    return {
      key: field("key"),
      region: field("region"),
      district: field("district"),
      description: field("description"),
      latitude: field("latitude"),
      longitude: field("longitude"),
      url: field("url"),
    };
  });
}

/** A description without the ` [key]` the publisher appends to every one. */
function nameOf(image: Image): string | undefined {
  const suffix = ` [${image.key}]`;
  const text = image.description;
  if (image.key === undefined) return clean(text);
  return clean(text?.endsWith(suffix) ? text.slice(0, -suffix.length) : text);
}

/** The department publishes that every snapshot is renewed every two minutes. */
const SNAPSHOT_REFRESH_SEC = 120;

/**
 * The Transport Department's traffic snapshot cameras: the English camera
 * list (`main`), and the same list in Traditional Chinese (`names`) for the
 * Chinese names. A camera has one view, its snapshot, which the publisher
 * renews every two minutes; the list says nothing of whether it works. Its
 * district is the camera's municipality, and its region describes the area. An
 * entry of the English list without a key is skipped as malformed, one
 * without a position as having no geometry.
 */
export function parseHkTdCameras(
  feed: CamerasReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const dc: DraftContext = { fetchedAt: ctx.fetchedAt, out };
  const chinese = new Map<string, string>();
  for (const body of payloads["names"] ?? []) {
    for (const image of imagesOf(body)) {
      const name = nameOf(image);
      if (image.key !== undefined && name !== undefined) chinese.set(image.key, name);
    }
  }
  for (const body of payloads["main"] ?? []) {
    for (const image of imagesOf(body)) {
      const key = image.key;
      const point = lonLat(image.longitude, image.latitude);
      if (key === undefined) {
        recordSkipped(feed.id, "malformed");
        continue;
      }
      if (point === undefined) {
        recordUnread(
          feed.id,
          positionSkip(image.longitude, image.latitude),
          cameraFeatureId(feed, key),
        );
        continue;
      }
      const english = nameOf(image);
      const zh = chinese.get(key);
      const names: LocalizedText[] = [
        ...(english === undefined ? [] : [{ lang: "en", text: english }]),
        ...(zh === undefined ? [] : [{ lang: "zh-Hant", text: zh }]),
      ];
      out.features.push(
        cameraDraft(feed, dc, {
          cameraId: key,
          point,
          names,
          type: "traffic",
          admin: {
            country: "HK",
            ...(image.district === undefined ? {} : { municipality: image.district }),
          },
          ...(image.region === undefined
            ? {}
            : { areaDescription: [{ lang: "en", text: image.region }] }),
          refreshSec: SNAPSHOT_REFRESH_SEC,
          imageRedistribution: imageRedistributionOf(feed, "allowed"),
          views: [{ key: "0" }],
        }),
      );
      out.observations.push(
        imageReading(feed, dc, {
          cameraId: key,
          viewKey: "0",
          status: "unknown",
          point,
          ...(image.url === undefined ? {} : { imageUrl: image.url }),
        }),
      );
    }
  }
  return out;
}
