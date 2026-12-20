import {
  type CifsIncident,
  type CifsSchedule,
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
    const collidesWithRoot = r.isSplit && rootIdCounts.has(id);
    const collidesWithUsed = used.has(id);
    const duplicateRoot = !r.isSplit && (rootIdCounts.get(id) ?? 0) > 1;
    if (collidesWithRoot || collidesWithUsed || duplicateRoot) {
      const seed = r.isSplit
        ? `split\0${r.rawSituationId}\0${r.splitEffectId ?? ""}`
        : `root\0${r.rawSituationId}`;
      let suffix = shortHash(seed);
      let candidate = `${id}~${suffix}`;
      let n = 1;
      while (used.has(candidate) || (r.isSplit && rootIdCounts.has(candidate))) {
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

function scheduleToXml(schedule: CifsSchedule): Record<string, string> {
  // Preserve strict cifsv2.xsd <xs:sequence> element order.
  const out: Record<string, string> = {};
  if (schedule.everyday !== undefined) out["everyday"] = schedule.everyday;
  if (schedule.monday !== undefined) out["monday"] = schedule.monday;
  if (schedule.tuesday !== undefined) out["tuesday"] = schedule.tuesday;
  if (schedule.wednesday !== undefined) out["wednesday"] = schedule.wednesday;
  if (schedule.thursday !== undefined) out["thursday"] = schedule.thursday;
  if (schedule.friday !== undefined) out["friday"] = schedule.friday;
  if (schedule.saturday !== undefined) out["saturday"] = schedule.saturday;
  if (schedule.sunday !== undefined) out["sunday"] = schedule.sunday;
  return out;
}

export function incidentToXml(incident: CifsIncident): Record<string, unknown> {
  return {
    "@_id": incident.id,
    ...(incident.parent_event !== undefined
      ? { parent_event: { "@_id": incident.parent_event.id } }
      : {}),
    ...(incident.creationtime !== undefined ? { creationtime: incident.creationtime } : {}),
    ...(incident.updatetime !== undefined ? { updatetime: incident.updatetime } : {}),
    ...(incident.source !== undefined
      ? {
          source: {
            reference: incident.source.reference,
            ...(incident.source.name !== undefined ? { name: incident.source.name } : {}),
            ...(incident.source.url !== undefined ? { url: incident.source.url } : {}),
          },
        }
      : {}),
    type: incident.type,
    ...(incident.subtype !== undefined ? { subtype: incident.subtype } : {}),
    description: incident.description,
    street: incident.street,
    polyline: incident.polyline,
    direction: incident.direction,
    ...(incident.lanes !== undefined
      ? {
          lanes: {
            lane: incident.lanes.map((l) => ({
              order: l.order,
              type: l.type,
              status: l.status,
            })),
          },
        }
      : {}),
    ...(incident.starttime !== undefined ? { starttime: incident.starttime } : {}),
    ...(incident.endtime !== undefined ? { endtime: incident.endtime } : {}),
    ...(incident.schedule !== undefined ? { schedule: scheduleToXml(incident.schedule) } : {}),
  };
}
