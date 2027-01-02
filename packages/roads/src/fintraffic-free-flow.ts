import { jsonOf, type OperationArguments } from "@openconditions/ingest-framework/importer";
import { parseFintrafficStations } from "./stations-fintraffic.js";

const VVAPAAS: Record<string, "1" | "2"> = { VVAPAAS1: "1", VVAPAAS2: "2" };

interface Constant {
  name?: unknown;
  value?: unknown;
  validFrom?: unknown;
  validTo?: unknown;
}

/** True when MM-DD `mmdd` falls within [from, to], honoring wrap-around windows. */
function inSeason(mmdd: string, from: string, to: string): boolean {
  if (from <= to) return mmdd >= from && mmdd <= to;
  return mmdd >= from || mmdd <= to; // window wraps the year end
}

/**
 * Extract each direction's native free-flow speed (VVAPAAS1/2) from a
 * Fintraffic per-station sensor-constants payload, choosing the constant whose
 * seasonal MM-DD window contains `on`. The composite percent-of-free-flow
 * sensors (e.g. `OHITUKSET_VVAPAAS1`) live on the sensorValues endpoint, not
 * here, and are excluded by requiring an exact VVAPAAS1/VVAPAAS2 name match.
 */
export function readFintrafficFreeFlow(
  body: Buffer,
  args: OperationArguments,
): { direction: "1" | "2"; freeFlowKph: number }[] {
  const payload = jsonOf(body, "the sensor constants") as { sensorConstantValues?: unknown } | null;
  const values = payload?.sensorConstantValues;
  if (!Array.isArray(values)) return [];
  const mmdd = new Date(String(args["on"])).toISOString().slice(5, 10);

  const chosen = new Map<"1" | "2", number>();
  for (const c of values as (Constant | null)[]) {
    const dir = typeof c?.name === "string" ? VVAPAAS[c.name] : undefined;
    if (!c || !dir) continue;
    const value = typeof c.value === "number" ? c.value : NaN;
    if (!Number.isFinite(value) || value <= 0) continue;
    const from = typeof c.validFrom === "string" ? c.validFrom : "01-01";
    const to = typeof c.validTo === "string" ? c.validTo : "12-31";
    if (!inSeason(mmdd, from, to)) continue;
    chosen.set(dir, value);
  }
  return [...chosen].map(([direction, freeFlowKph]) => ({ direction, freeFlowKph }));
}

/** The numbers of the registry's placed stations, in its order. */
export function readFintrafficStations(body: Buffer): { station: string }[] {
  const stations = [...parseFintrafficStations(body).keys()];
  return stations.flatMap((station) => (/^\d{1,12}$/.test(station) ? [{ station }] : []));
}
