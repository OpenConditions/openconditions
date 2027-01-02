import {
  getXmlChild,
  getXmlChildren,
  getXmlChildText,
  parseXmlDocument,
  xmlText,
} from "@openconditions/datex2";
import {
  accountFor,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { own, siteId } from "../records.js";
import { connectorStatusDraft, type EvseInput, type EvseStatus, siteDraft } from "../site.js";
import { isRecord, placeFromText, positiveNumber, type Raw, text, unplacedReason } from "./raw.js";

/**
 * The OCPP connector states the devices report. Only `CHARGING` says energy
 * flows; the other states of a session (preparing, suspended, finishing) and
 * a bare `OCCUPIED` say the connector is in use. An offline device says
 * nothing of its connectors.
 */
const STATES: Readonly<Record<string, EvseStatus>> = {
  AVAILABLE: "available",
  CHARGING: "charging",
  OCCUPIED: "occupied",
  PREPARING: "occupied",
  SUSPENDED_EV: "occupied",
  SUSPENDED_EVSE: "occupied",
  FINISHING: "occupied",
  RESERVED: "reserved",
  FAULTED: "out_of_order",
  FAULT: "out_of_order",
  UNAVAILABLE: "inoperative",
  OFFLINE: "unknown",
};

/** The lowest of a placemark's device ids; undefined without any. */
function lowestId(ids: readonly string[]): string | undefined {
  if (ids.length === 0) return undefined;
  if (ids.every((id) => /^\d+$/.test(id))) {
    return ids.reduce((low, id) => (Number(id) < Number(low) ? id : low));
  }
  return [...ids].sort()[0];
}

/** The `chargingdevice` entries of a placemark: JSON in the `value` of each, none where that is unreadable. */
function devicesOf(placemark: unknown): (Raw | undefined)[] {
  const data = getXmlChildren(getXmlChild(placemark, "ExtendedData"), "Data");
  return data.flatMap((entry) => {
    if (entry["@_name"] !== "chargingdevice") return [];
    const value = xmlText(entry["value"]);
    try {
      const device = JSON.parse(value ?? "") as unknown;
      return [isRecord(device) ? device : undefined];
    } catch {
      return [undefined];
    }
  });
}

/**
 * Chargy's KML: a placemark per site, each charging device in it a charge
 * point keyed by the device id, each of its connectors a plug keyed by the
 * connector id, with the connector's live OCPP state read as of the fetch
 * (the file carries no time). The file names no plug standard: its
 * descriptions say Type 2 even at 400 kW, so every plug is `UNKNOWN`. A site
 * has no id of its own and is keyed by its lowest device id: numerically when
 * every id is a number, as Chargy's are, else the first in string order. A
 * placemark without a device id, or keyed again by one, is malformed; one
 * without a position, or with one that places nothing, is counted as such. A
 * connector state outside the OCPP states is no reading and counted.
 */
export function parseChargy(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const seen = new Set<string>();
  for (const body of payloads["main"] ?? []) {
    const doc = parseXmlDocument(body, {
      isArray: (name) => name === "Placemark" || name === "Data",
    });
    const document = getXmlChild(getXmlChild(doc, "kml"), "Document");
    if (document === undefined) throw new Error("no KML document of the Chargy stations");
    accountFor(body);
    for (const placemark of getXmlChildren(document, "Placemark")) {
      const [lon, lat] = (
        getXmlChildText(getXmlChild(placemark, "Point"), "coordinates") ?? ""
      ).split(",");
      const point = placeFromText(lat, lon);
      const listed = devicesOf(placemark);
      const devices = listed.flatMap((device) => {
        const id = text(device?.["id"]);
        return device === undefined || id === undefined ? [] : [{ id, device }];
      });
      const stationId = lowestId(devices.map((d) => d.id));
      // The lowest id is known only among all of them.
      const site =
        stationId === undefined || devices.length < listed.length
          ? undefined
          : siteId(feed, stationId);
      if (stationId === undefined || seen.has(stationId)) {
        recordUnread(feed.id, "malformed", site);
        continue;
      }
      if (point === undefined) {
        recordUnread(feed.id, unplacedReason(lat, lon), site);
        continue;
      }
      seen.add(stationId);

      const evses: EvseInput[] = [];
      const states: { evseKey: string; connectorId: string; status: EvseStatus }[] = [];
      for (const { id, device } of devices) {
        const connectors = (Array.isArray(device["connectors"]) ? device["connectors"] : []).filter(
          isRecord,
        );
        // The device's name (`CP2500`) is the label on it.
        const label = text(device["name"]);
        evses.push({
          key: id,
          ...(label === undefined ? {} : { physicalReference: label }),
          connectors: connectors.flatMap((c) => {
            const connectorId = text(c["id"]);
            if (connectorId === undefined) return [];
            const state = text(c["description"])?.toUpperCase();
            const status = own(STATES, state);
            if (status !== undefined) states.push({ evseKey: id, connectorId, status });
            else if (state !== undefined) recordSkipped(feed.id, "unknown_value");
            const kw = positiveNumber(c["maxchspeed"]);
            return [
              {
                id: connectorId,
                standard: "UNKNOWN",
                ...(kw === undefined ? {} : { maxPowerKw: kw }),
              },
            ];
          }),
        });
      }
      out.features.push(
        siteDraft(
          feed,
          {
            stationId,
            point,
            name: getXmlChildText(placemark, "name"),
            address: { text: getXmlChildText(placemark, "address") },
            evses,
          },
          ctx.fetchedAt,
        ),
      );
      for (const s of states) {
        out.observations.push(connectorStatusDraft(feed, { stationId, ...s, point }, ctx));
      }
    }
  }
  return out;
}
