import {
  type CifsIncident,
  type InternalIncidentResult,
  shortHash,
} from "./situation-cifs-types.js";

export function disambiguateFeedIds(results: InternalIncidentResult[]): CifsIncident[] {
  const rootIdCounts = new Map<string, number>();
  for (const r of results) {
    if (!r.isSplit) {
      rootIdCounts.set(r.incident.id, (rootIdCounts.get(r.incident.id) ?? 0) + 1);
    }
  }

  const used = new Set<string>();
  const out: CifsIncident[] = [];
  for (const r of results) {
    let id = r.incident.id;
    const duplicateRoot = !r.isSplit && (rootIdCounts.get(id) ?? 0) > 1;
    // Encoded roots contain no '#', and every split ID does. Hex suffixes
    // preserve that distinction, so only used IDs and duplicate roots matter.
    if (used.has(id) || duplicateRoot) {
      const seed = r.isSplit
        ? `split\0${r.rawSituationId}\0${r.splitEffectId ?? ""}`
        : `root\0${r.rawSituationId}`;
      let suffix = shortHash(seed);
      let candidate = `${id}~${suffix}`;
      let n = 1;
      while (used.has(candidate)) {
        suffix = shortHash(`${seed}\0${n++}`);
        candidate = `${id}~${suffix}`;
      }
      id = candidate;
    }
    used.add(id);
    out.push(id === r.incident.id ? r.incident : { ...r.incident, id });
  }
  return out;
}

// Only internally built incidents reach this mapper. Source, lane and schedule
// fields are constructed in the order required by cifsv2.xsd.
export function incidentToXml(incident: CifsIncident): Record<string, unknown> {
  return {
    "@_id": incident.id,
    ...(incident.parent_event !== undefined
      ? { parent_event: { "@_id": incident.parent_event.id } }
      : {}),
    ...(incident.creationtime !== undefined ? { creationtime: incident.creationtime } : {}),
    ...(incident.updatetime !== undefined ? { updatetime: incident.updatetime } : {}),
    ...(incident.source !== undefined ? { source: incident.source } : {}),
    type: incident.type,
    ...(incident.subtype !== undefined ? { subtype: incident.subtype } : {}),
    description: incident.description,
    street: incident.street,
    polyline: incident.polyline,
    direction: incident.direction,
    ...(incident.lanes !== undefined ? { lanes: { lane: incident.lanes } } : {}),
    ...(incident.starttime !== undefined ? { starttime: incident.starttime } : {}),
    ...(incident.endtime !== undefined ? { endtime: incident.endtime } : {}),
    ...(incident.schedule !== undefined ? { schedule: incident.schedule } : {}),
  };
}
