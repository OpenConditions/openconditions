import { isXmlObject } from "@openconditions/datex2";
import type { Issue } from "@openconditions/model";
import { CIFS_LANE_STATUSES, CIFS_ROADSIDES } from "@openconditions/model-roads";
import {
  isPlainObject,
  type PlainObject,
  parseIntInRange,
  readScalarField,
} from "./cifs-fields.js";
import type { LaneStatus, RoadEvent } from "./model.js";

const OPEN_LANE_STATUSES = new Set<string>(["OPEN_LANE", "OPEN", "OPENED"]);
const CLOSED_LANE_STATUSES = new Set<string>(["CLOSED_LANE", "CLOSE", "CLOSED"]);
const KNOWN_LANE_STATUSES = new Set<string>(CIFS_LANE_STATUSES);
const KNOWN_ROADSIDES = new Set<string>(CIFS_ROADSIDES);

interface NormalizedLane {
  order: number;
  type: string;
  status: "open" | "closed";
}

export interface ParsedLaneData {
  lanesAffected?: RoadEvent["lanesAffected"];
  issues: Issue[];
}

function roadsideMatchesLanes(roadside: string, trafficLanes: readonly NormalizedLane[]): boolean {
  const n = trafficLanes.length;
  const closedPos: number[] = [];
  for (let i = 0; i < n; i++) {
    if (trafficLanes[i]?.status === "closed") closedPos.push(i);
  }
  if (closedPos.length === 0) return true;
  const count = closedPos.length;
  if (roadside === "LEFT") {
    return count < n && closedPos.every((pos, idx) => pos === idx);
  }
  if (roadside === "RIGHT") {
    return count < n && closedPos.every((pos, idx) => pos === n - count + idx);
  }
  if (roadside === "MIDDLE") {
    const firstClosed = closedPos[0];
    const lastClosed = closedPos.at(-1);
    return (
      firstClosed !== undefined && lastClosed !== undefined && firstClosed > 0 && lastClosed < n - 1
    );
  }
  return false;
}

export function parseLanesField(
  node: PlainObject,
  incidentType: string,
  isSingleDirectionLine: boolean,
  format: "xml" | "json",
): ParsedLaneData {
  const hasLanes = Object.hasOwn(node, "lanes") && node["lanes"] !== undefined;
  const hasImpact = Object.hasOwn(node, "lane_impact") && node["lane_impact"] !== undefined;
  if (!hasLanes && !hasImpact) return { issues: [] };
  const rawLanes = node["lanes"];
  const rawLaneImpact = node["lane_impact"];

  const issueOf = (sourcePath: string, sourceText: string): ParsedLaneData => ({
    ...(incidentType !== "ROAD_CLOSED" ? { lanesAffected: { vehicleImpact: "unknown" } } : {}),
    issues: [{ code: "invalid_value", sourcePath, sourceText }],
  });

  if (incidentType === "ROAD_CLOSED") {
    return issueOf(
      hasLanes ? "lanes" : "lane_impact",
      "partial lane data is not valid on ROAD_CLOSED",
    );
  }
  if (!isSingleDirectionLine) {
    return issueOf(
      hasLanes ? "lanes" : "lane_impact",
      "partial lane data requires a single-direction line",
    );
  }

  let parsedLanes: NormalizedLane[] | undefined;
  if (hasLanes) {
    let rawItems: unknown[];
    if (format === "xml") {
      if (!isXmlObject(rawLanes)) {
        return issueOf("lanes", "malformed lanes element");
      }
      const extraKeys = Object.keys(rawLanes).filter((k) => !k.startsWith("@_") && k !== "lane");
      if (extraKeys.length > 0) {
        return issueOf(`lanes.${extraKeys[0]}`, "unexpected child element in lanes");
      }
      const laneProp = rawLanes["lane"];
      // Keep every raw <lane> entry (including empty <lane/>) so malformed items are never dropped.
      rawItems = laneProp === undefined ? [] : Array.isArray(laneProp) ? laneProp : [laneProp];
    } else if (Array.isArray(rawLanes)) {
      rawItems = rawLanes;
    } else if (isPlainObject(rawLanes) && Array.isArray(rawLanes["lane"])) {
      rawItems = rawLanes["lane"];
    } else {
      return issueOf("lanes", "malformed lanes field");
    }
    if (rawItems.length === 0) return issueOf("lanes", "empty lanes list");

    const seenOrders = new Set<number>();
    const items: NormalizedLane[] = [];
    for (const [i, entry] of rawItems.entries()) {
      if (!isPlainObject(entry)) {
        return issueOf(`lanes[${i}]`, "malformed lane entry");
      }
      const orderField =
        format === "xml"
          ? readScalarField(entry, "order", format)
          : entry["order"] === undefined || entry["order"] === null
            ? { state: "absent" as const }
            : typeof entry["order"] === "number" || typeof entry["order"] === "string"
              ? { state: "ok" as const, value: entry["order"] }
              : { state: "malformed" as const, raw: entry["order"] };
      const typeField = readScalarField(entry, "type", format);
      const statusField = readScalarField(entry, "status", format);

      const order =
        orderField.state === "ok" ? parseIntInRange(orderField.value, 0, 99) : undefined;
      if (order === undefined) return issueOf(`lanes[${i}].order`, String(entry["order"] ?? ""));
      if (seenOrders.has(order)) {
        return issueOf(`lanes[${i}].order`, `duplicate lane order ${order}`);
      }
      seenOrders.add(order);
      if (typeField.state !== "ok")
        return issueOf(`lanes[${i}].type`, "invalid or missing lane type");
      if (statusField.state !== "ok" || !KNOWN_LANE_STATUSES.has(statusField.value)) {
        return issueOf(
          `lanes[${i}].status`,
          statusField.state === "ok" ? statusField.value : "invalid or missing lane status",
        );
      }
      const status: "open" | "closed" = CLOSED_LANE_STATUSES.has(statusField.value)
        ? "closed"
        : OPEN_LANE_STATUSES.has(statusField.value)
          ? "open"
          : "closed";
      items.push({ order, type: typeField.value, status });
    }
    items.sort((a, b) => a.order - b.order);
    parsedLanes = items;
  }

  let parsedImpact: { totalClosedLanes: number; roadside: string } | undefined;
  if (hasImpact) {
    if (!isPlainObject(rawLaneImpact)) {
      return issueOf("lane_impact", "malformed lane_impact");
    }
    const closedField =
      format === "xml"
        ? readScalarField(rawLaneImpact, "total_closed_lanes", format)
        : rawLaneImpact["total_closed_lanes"] === undefined ||
            rawLaneImpact["total_closed_lanes"] === null
          ? { state: "absent" as const }
          : typeof rawLaneImpact["total_closed_lanes"] === "number" ||
              typeof rawLaneImpact["total_closed_lanes"] === "string"
            ? { state: "ok" as const, value: rawLaneImpact["total_closed_lanes"] }
            : { state: "malformed" as const, raw: rawLaneImpact["total_closed_lanes"] };
    const roadsideField = readScalarField(rawLaneImpact, "roadside", format);
    const totalClosedLanes =
      closedField.state === "ok" ? parseIntInRange(closedField.value, 0, 99) : undefined;
    if (totalClosedLanes === undefined) {
      return issueOf(
        "lane_impact.total_closed_lanes",
        String(rawLaneImpact["total_closed_lanes"] ?? ""),
      );
    }
    if (roadsideField.state !== "ok" || !KNOWN_ROADSIDES.has(roadsideField.value)) {
      return issueOf(
        "lane_impact.roadside",
        roadsideField.state === "ok" ? roadsideField.value : "invalid or missing roadside",
      );
    }
    parsedImpact = { totalClosedLanes, roadside: roadsideField.value };
  }

  if (parsedLanes !== undefined) {
    // Only traffic lanes ("LANE" per cifsv2.xsd) determine traffic lane counts.
    const trafficLanes = parsedLanes.filter((l) => l.type.toUpperCase() === "LANE");
    if (trafficLanes.length === 0) {
      return issueOf("lanes", "no traffic lanes (type=LANE) in lanes list");
    }
    const offset = parsedLanes[0]?.order === 0 ? 1 : 0;
    const closedCount = trafficLanes.filter((l) => l.status === "closed").length;
    if (parsedImpact !== undefined) {
      if (parsedImpact.totalClosedLanes !== closedCount) {
        return issueOf(
          "lane_impact.total_closed_lanes",
          `lane_impact (${parsedImpact.totalClosedLanes}) conflicts with lanes (${closedCount})`,
        );
      }
      if (!roadsideMatchesLanes(parsedImpact.roadside, trafficLanes)) {
        return issueOf(
          "lane_impact.roadside",
          `lane_impact roadside ${parsedImpact.roadside} conflicts with closed lane positions`,
        );
      }
    }
    const lanes: LaneStatus[] = trafficLanes.map((l) => ({
      index: l.order + offset,
      status: l.status,
    }));
    // Never synthesize all_lanes_closed from partial lane data on a non-ROAD_CLOSED incident.
    if (closedCount === trafficLanes.length) {
      return {
        lanesAffected: {
          total: trafficLanes.length,
          closed: closedCount,
          lanes,
          vehicleImpact: "unknown",
        },
        issues: [
          {
            code: "invalid_value",
            sourcePath: "lanes",
            sourceText: "all listed traffic lanes closed on non-ROAD_CLOSED incident",
          },
        ],
      };
    }
    return {
      lanesAffected: {
        total: trafficLanes.length,
        closed: closedCount,
        lanes,
        vehicleImpact: closedCount > 0 ? "some-lanes-closed" : "all-lanes-open",
      },
      issues: [],
    };
  }

  // Only lane_impact present: total lane count is unknown, so never derive all_lanes_closed.
  if (parsedImpact === undefined) return { issues: [] };
  const closed = parsedImpact.totalClosedLanes;
  return {
    lanesAffected: {
      closed,
      vehicleImpact: closed > 0 ? "some-lanes-closed" : "all-lanes-open",
    },
    issues: [],
  };
}
