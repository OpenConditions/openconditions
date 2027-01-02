import type { Buffer } from "node:buffer";
import { decodeOcpiList, isRecord, text } from "./decode.js";

export interface OcpdbSource {
  name: string;
  /** `null` where the source names none, absent where the list does not say whether it has one. */
  license?: string | null;
  /** The page of the licence. */
  licenseUrl?: string;
  contributor?: string;
}

/**
 * EVSE uid to the tariff ids that apply to it, from the OCPI 3.0
 * tariff-associations endpoint. An association's own `id` is the id the 2.2
 * tariffs endpoint publishes the tariff under; its `tariff_id` is the 3.0 id,
 * which the 2.2 endpoint does not resolve, so it is read only when `id` is absent.
 */
export function ocpdbAssociations(payload: Buffer): Map<string, string[]> {
  const byEvse = new Map<string, string[]>();
  for (const association of decodeOcpiList<unknown>(payload)) {
    if (!isRecord(association)) continue;
    const tariffId = text(association.id) ?? text(association.tariff_id);
    if (tariffId === undefined || !Array.isArray(association.evses)) continue;
    for (const evse of association.evses) {
      const uid = isRecord(evse) ? text(evse.evse_uid) : undefined;
      if (uid === undefined) continue;
      const ids = byEvse.get(uid);
      if (ids === undefined) byEvse.set(uid, [tariffId]);
      else if (!ids.includes(tariffId)) ids.push(tariffId);
    }
  }
  return byEvse;
}

/** The upstream sources an OCPDB location can name, by `uid`, with their licence, its page and their contributor. */
export function ocpdbSources(payload: Buffer): Map<string, OcpdbSource> {
  const sources = new Map<string, OcpdbSource>();
  for (const entry of decodeOcpiList<unknown>(payload)) {
    if (!isRecord(entry)) continue;
    const uid = text(entry.uid);
    if (uid === undefined) continue;
    const source: OcpdbSource = { name: text(entry.name) ?? uid };
    const stated = entry.attribution_license;
    const licenseUrl = text(entry.attribution_url);
    const contributor = text(entry.attribution_contributor);
    if (stated === null || typeof stated === "string") source.license = text(stated) ?? null;
    if (licenseUrl !== undefined) source.licenseUrl = licenseUrl;
    if (contributor !== undefined) source.contributor = contributor;
    sources.set(uid, source);
  }
  return sources;
}
