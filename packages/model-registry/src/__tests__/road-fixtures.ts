import { provenance } from "./fit-records.js";

export const COMPASS: Readonly<Record<string, string>> = {
  Northbound: "N",
  Southbound: "S",
  Eastbound: "E",
  Westbound: "W",
};

/** An instant for a local wall-clock time in an IANA zone, with its offset. */
export function zoned(date: string, time: string, zone: string): string {
  const guess = Date.parse(`${date}T${time}Z`);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(guess));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  const shown = Date.parse(
    `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}Z`,
  );
  const offsetMin = (shown - guess) / 60000;
  const sign = offsetMin < 0 ? "-" : "+";
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${date}T${time}${sign}${hh}:${mm}`;
}

export interface NvdbObject {
  id: number;
  metadata: { versjon: number };
  egenskaper: { navn: string; verdi?: unknown }[];
  geometri: { wkt: string };
  lokasjon: { vegsystemreferanser?: { kortform: string }[] };
}
export const prop = <T = string>(o: NvdbObject, name: string) =>
  o.egenskaper.find((e) => e.navn === name)?.verdi as T | undefined;

/**
 * NVDB's WKT lists latitude before longitude, and a Z of -999999 means the
 * height is unknown; both are corrected here, so a geometry leaves in
 * RFC 7946 order.
 */
function nvdbGeometry(wkt: string): { type: string; coordinates: unknown } {
  const pairs = (s: string) =>
    s.split(",").map((p) => {
      const [lat, lon] = p.trim().split(/\s+/).map(Number);
      return [lon!, lat!];
    });
  const body = wkt.slice(wkt.indexOf("(")).replace(/^\(+|\)+$/g, "");
  if (wkt.startsWith("POINT")) return { type: "Point", coordinates: pairs(body)[0] };
  if (wkt.startsWith("LINESTRING")) return { type: "LineString", coordinates: pairs(body) };
  return { type: "Polygon", coordinates: [pairs(body)] };
}
export const nvdbLocation = (o: NvdbObject) => {
  const geometry = nvdbGeometry(o.geometri.wkt);
  const ref = o.lokasjon.vegsystemreferanser?.[0]?.kortform;
  return {
    geometry,
    extent:
      geometry.type === "Point" ? "point" : geometry.type === "LineString" ? "linear" : "area",
    geometryOrigin: "source",
    fuzziness: "exact",
    admin: { country: "NO" },
    ...(ref === undefined ? {} : { roads: [{ ref: ref.split(" ")[0] }] }),
  };
};
export const nvdbProvenance = (o: NvdbObject) => ({
  ...provenance("no-nvdb", "nvdb", String(o.id), "Statens vegvesen", "NLOD-2.0"),
  recordVersion: String(o.metadata.versjon),
});
