import { readFileSync } from "node:fs";
import { parseDatexSnapshot } from "../../datex.js";
import { reconcileRoadSnapshots } from "../../snapshot.js";
import type { SourceDescriptor } from "../../types.js";

/** The six records from the reviewed 2026-09-12 NDW capture and their source terms. */
export const xml = readFileSync(
  new URL("../fixtures/ndw/restrictions-v3.xml", import.meta.url),
  "utf8",
);

export const ndwSource: SourceDescriptor = {
  id: "nl-ndw-events",
  attribution: "NDW / Rijkswaterstaat",
  country: "NL",
  license: "CC0-1.0",
  licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
};

export const HEIGHT_ID = "nl-ndw-events:RWS01_M1080891_NARROW_LANES_D2_WWA";
export const LORRY_POSITIVE_ID = "nl-ndw-events:NLRWS_0005382945_1";
export const LORRY_NEGATIVE_ID = "nl-ndw-events:NLRWS_0005406494_1";

export function ndwSnapshot(source = xml) {
  return reconcileRoadSnapshots([parseDatexSnapshot(source, ndwSource)]);
}

export function eventOf(id: string, source = xml) {
  const found = ndwSnapshot(source).observations.find((e) => e.id === id);
  if (!found) throw new Error(`no observation ${id}`);
  return found;
}
