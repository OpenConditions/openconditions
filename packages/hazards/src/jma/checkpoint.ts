import { createHash } from "node:crypto";
import { admitJmaWarnings, type JmaWithheld } from "./admission.js";
import { JMA_QUAKE_HORIZON_MS } from "./operations.js";
import type { JmaReport } from "./report.js";
import { assertJmaRights } from "./rights.js";
import { applyJmaAreaReports, type JmaAreaState } from "./state.js";

/** The representation of {@link JmaCheckpoint} this reader writes and reads. */
export const JMA_STATE_VERSION = 1;

/** The lifecycle of every unit JMA has reported, releases and cancellations included. */
export interface JmaLifecycle {
  native: JmaAreaState;
  withheld: JmaWithheld;
}

/** {@link JmaLifecycle} as it is stored: each report once, by the digest of its content. */
interface JmaCheckpoint {
  withheld: JmaWithheld;
  reports: Record<string, JmaReport>;
  products: Record<string, string>;
  areas: Record<string, { report: string; warning: JmaReport["warnings"][number]; ended: boolean }>;
}

const MAX_AREAS = 20_000;
const MAX_UNITS = 4_096;

export function readJmaCheckpoint(data: Uint8Array): JmaLifecycle {
  const stored = JSON.parse(Buffer.from(data).toString("utf8")) as JmaCheckpoint;
  const report = (id: string) => {
    const held = stored.reports[id];
    if (!held) throw new Error("JMA: corrupt report reference");
    return held;
  };
  return {
    withheld: stored.withheld,
    native: {
      products: Object.fromEntries(
        Object.entries(stored.products).map(([key, id]) => [key, report(id)]),
      ),
      areas: Object.fromEntries(
        Object.entries(stored.areas).map(([key, a]) => [key, { ...a, report: report(a.report) }]),
      ),
    },
  };
}

export function writeJmaCheckpoint({ native, withheld }: JmaLifecycle, maxBytes: number): Buffer {
  const bound = "JMA: lifecycle state bound exceeded; retaining last good publication";
  // Refuse cardinality overflow before hashing or serializing large shared reports.
  if (
    Object.keys(native.areas).length > MAX_AREAS ||
    Object.keys(native.products).length > MAX_UNITS ||
    Object.keys(withheld).length > MAX_UNITS
  )
    throw new Error(bound);
  const reports: Record<string, JmaReport> = {};
  const references = new WeakMap<JmaReport, string>();
  const ref = (report: JmaReport) => {
    const known = references.get(report);
    if (known) return known;
    const id = createHash("sha256").update(JSON.stringify(report)).digest("hex");
    reports[id] = report;
    references.set(report, id);
    return id;
  };
  const stored: JmaCheckpoint = {
    withheld,
    reports,
    products: Object.fromEntries(Object.entries(native.products).map(([k, r]) => [k, ref(r)])),
    areas: Object.fromEntries(
      Object.entries(native.areas).map(([k, a]) => [k, { ...a, report: ref(a.report) }]),
    ),
  };
  const data = Buffer.from(JSON.stringify(stored));
  if (data.length > maxBytes) throw new Error(bound);
  return data;
}

/**
 * The lifecycle after `reports`. Every report kept is held to the rights rules
 * again. A quake poll with one report they refuse fails; of the warnings, such
 * a report only freezes its own unit.
 */
export function reduceJma(
  previous: JmaLifecycle | undefined,
  reports: readonly JmaReport[],
  { at, warnings }: { at: number; warnings: boolean },
): JmaLifecycle {
  for (const report of new Set([
    ...Object.values(previous?.native.products ?? {}),
    ...Object.values(previous?.native.areas ?? {}).map((area) => area.report),
    ...(warnings ? [] : reports),
  ]))
    assertJmaRights(report);
  // Removing old quake tombstones is safe only because reports behind this floor are ignored.
  const floor = at - JMA_QUAKE_HORIZON_MS;
  const current = (r: JmaReport) =>
    !r.family.startsWith("VXSE") || Date.parse(r.controlAt) >= floor;
  const base: JmaAreaState = {
    products: Object.fromEntries(
      Object.entries(previous?.native.products ?? {}).filter(([, report]) => current(report)),
    ),
    areas: previous?.native.areas ?? {},
  };
  const eligible = reports.filter(current);
  const withheld = previous?.withheld ?? {};
  return warnings
    ? admitJmaWarnings(base, withheld, eligible)
    : { native: applyJmaAreaReports(base, eligible), withheld };
}
