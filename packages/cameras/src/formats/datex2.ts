import { parseDatexCameraDevices, parseXmlDocument } from "@openconditions/datex2";
import {
  accountFor,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import { cameraDraft, type DraftContext, imageReading, imageRedistributionOf } from "../camera.js";
import type { CamerasReaderFeed } from "../feed-schema.js";
import { cameraFeatureId, entryOf } from "../records.js";

/** The publication's language: DGT writes its road destinations in Spanish. */
const LANG = "es";

/**
 * The provinces and autonomous cities of Spain by the names DGT and the
 * official lists write them by (in Spanish, in the co-official language, with
 * the article in front or behind), without case or accents: the part of their
 * ISO 3166-2 code after `ES-`.
 */
const PROVINCES: Readonly<Record<string, string>> = {
  "a coruna": "C",
  alacant: "A",
  alava: "VI",
  albacete: "AB",
  alicante: "A",
  "alicante/alacant": "A",
  almeria: "AL",
  "araba/alava": "VI",
  asturias: "O",
  avila: "AV",
  badajoz: "BA",
  baleares: "PM",
  "balears, illes": "PM",
  barcelona: "B",
  bizkaia: "BI",
  burgos: "BU",
  caceres: "CC",
  cadiz: "CA",
  cantabria: "S",
  castello: "CS",
  castellon: "CS",
  "castellon/castello": "CS",
  ceuta: "CE",
  "ciudad real": "CR",
  cordoba: "CO",
  "coruna, a": "C",
  cuenca: "CU",
  gerona: "GI",
  gipuzkoa: "SS",
  girona: "GI",
  granada: "GR",
  guadalajara: "GU",
  guipuzcoa: "SS",
  huelva: "H",
  huesca: "HU",
  "illes balears": "PM",
  "islas baleares": "PM",
  jaen: "J",
  "la coruna": "C",
  "la rioja": "LO",
  "las palmas": "GC",
  leon: "LE",
  lerida: "L",
  lleida: "L",
  lugo: "LU",
  madrid: "M",
  malaga: "MA",
  melilla: "ML",
  murcia: "MU",
  navarra: "NA",
  orense: "OR",
  ourense: "OR",
  palencia: "P",
  "palmas, las": "GC",
  pontevedra: "PO",
  "rioja, la": "LO",
  salamanca: "SA",
  "santa cruz de tenerife": "TF",
  segovia: "SG",
  sevilla: "SE",
  soria: "SO",
  tarragona: "T",
  teruel: "TE",
  toledo: "TO",
  valencia: "V",
  "valencia/valencia": "V",
  valladolid: "VA",
  vizcaya: "BI",
  zamora: "ZA",
  zaragoza: "Z",
};

function provinceOf(name: string | undefined): string | undefined {
  const key = name?.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
  const code = entryOf(PROVINCES, key);
  return code === undefined ? undefined : `ES-${code}`;
}

/**
 * Traffic cameras of a DATEX II v3 device publication, as DGT publishes
 * them: a camera per device with one view, which looks along the road's
 * reference direction where the device says so, towards the destination it
 * names, and whose still is the device's URL. The camera is named for its
 * road and that destination, and placed in the publisher's country, its
 * province and municipality, with the autonomous community as the area's
 * description. A province outside the known ones is left out and counted. The device's
 * update time dates its record, not its image, and
 * the publication says nothing of whether a camera works. The images sit on
 * a portal whose legal notice reserves them, so their licence is unknown.
 * A camera without a placeable point is counted as `no_geometry`.
 */
export function parseDatex2Cameras(
  feed: CamerasReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const dc: DraftContext = { fetchedAt: ctx.fetchedAt, out };
  for (const body of payloads["main"] ?? []) {
    const devices = parseDatexCameraDevices(parseXmlDocument(body), { sourceId: feed.id });
    accountFor(body);
    for (const device of devices) {
      if (device.point === undefined) {
        recordUnread(feed.id, "no_geometry", cameraFeatureId(feed, device.id));
        continue;
      }
      const name = [device.roadName, device.roadDestination]
        .filter((part) => part !== undefined)
        .join(" → ");
      const subdivision = provinceOf(device.province);
      if (device.province !== undefined && subdivision === undefined) {
        recordSkipped(feed.id, "unknown_value");
      }
      const toward = device.roadDestination;
      const direction =
        device.directionRoad !== undefined || toward !== undefined
          ? {
              value: device.directionRoad ?? ("unknown" as const),
              basis: "road_reference" as const,
              ...(toward === undefined ? {} : { toward }),
            }
          : undefined;
      out.features.push(
        cameraDraft(feed, dc, {
          cameraId: device.id,
          point: device.point,
          names: name === "" ? [] : [{ lang: LANG, text: name }],
          type: "traffic",
          ...(device.roadName === undefined
            ? {}
            : {
                road: {
                  ref: device.roadName,
                  ...(device.kilometrePoint === undefined ? {} : { kmFrom: device.kilometrePoint }),
                },
              }),
          ...(device.country === undefined
            ? {}
            : {
                admin: {
                  country: device.country,
                  ...(subdivision === undefined ? {} : { subdivision }),
                  ...(device.municipality === undefined
                    ? {}
                    : { municipality: device.municipality }),
                },
              }),
          ...(device.autonomousCommunity !== undefined
            ? { areaDescription: [{ lang: LANG, text: device.autonomousCommunity }] }
            : {}),
          imageRedistribution: imageRedistributionOf(feed, "unknown"),
          views: [{ key: "0", ...(direction === undefined ? {} : { direction }) }],
        }),
      );
      out.observations.push(
        imageReading(feed, dc, {
          cameraId: device.id,
          viewKey: "0",
          status: "unknown",
          point: device.point,
          ...(device.imageUrl === undefined ? {} : { imageUrl: device.imageUrl }),
        }),
      );
    }
  }
  return out;
}
