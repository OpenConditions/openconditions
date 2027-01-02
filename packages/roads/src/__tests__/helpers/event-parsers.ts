import { parseAutobahn } from "../../autobahn.js";
import { parseCars } from "../../cars.js";
import { parseCifs } from "../../cifs.js";
import { parseDatexSituations } from "../../datex.js";
import { parseDigitraffic } from "../../digitraffic.js";
import { parseFlatJson } from "../../flatjson.js";
import { parseGddkia } from "../../gddkia.js";
import { parseGeoJson } from "../../geojson.js";
import { parseIbi511, parseIbi511Conditions } from "../../ibi511.js";
import { parseLtaIncidents } from "../../lta.js";
import { parseOhgoEvents } from "../../ohgo-events.js";
import { parseOpen511 } from "../../open511.js";
import type { SnapshotEvent } from "../../snapshot.js";
import { parseTrafikverket } from "../../trafikverket.js";
import type { SourceDescriptor } from "../../types.js";
import { parseVicDisruptions } from "../../vic-disruptions.js";
import { parseWaWebeoc } from "../../wa-webeoc.js";
import { parseWzdx } from "../../wzdx.js";

type EventParser = (input: Buffer, source: SourceDescriptor) => SnapshotEvent[];

/** The records each situation format reads, before they are folded into situations. */
const EVENT_PARSERS: Readonly<Record<string, EventParser>> = {
  autobahn: parseAutobahn,
  cars: parseCars,
  cifs: parseCifs,
  datex2: parseDatexSituations,
  digitraffic: parseDigitraffic,
  flatjson: parseFlatJson,
  gddkia: parseGddkia,
  geojson: parseGeoJson,
  ibi511: parseIbi511,
  "ibi511-conditions": parseIbi511Conditions,
  lta: parseLtaIncidents,
  "ohgo-events": parseOhgoEvents,
  open511: parseOpen511,
  trafikverket: parseTrafikverket,
  "vic-disruptions": parseVicDisruptions,
  "wa-webeoc": parseWaWebeoc,
  wzdx: parseWzdx,
};

/** The record parser of a situation format; throws for one that has none. */
export function eventParserOf(format: string): EventParser {
  const parse = Object.hasOwn(EVENT_PARSERS, format) ? EVENT_PARSERS[format] : undefined;
  if (parse === undefined) throw new Error(`no event parser for ${format}`);
  return parse;
}
