import type { Effect, Validity } from "@openconditions/model";
import { datexDiscriminator } from "@openconditions/model-roads";
import type { DelaySupplement } from "./situation-datex-effects.js";
import { buildValidity } from "./situation-datex-timing.js";
import { comment, type DatexComment, type DatexRec, extended } from "./situation-datex-xml.js";

/**
 * v3 dropped v2's `improbable`; it travels as an extended value. The record
 * must state a probability, so one nobody stated is an extended `unknown`
 * rather than a guess.
 */
export const PROBABILITY: Readonly<Record<string, string | DatexRec>> = {
  observed: "certain",
  likely: "probable",
  possible: "riskOf",
  unlikely: extended("improbable"),
  unknown: extended("unknown"),
};

const COMPLIANCE: Readonly<Record<string, string | DatexRec>> = {
  mandatory: "mandatory",
  advisory: "advisory",
  unknown: extended("unknown"),
};

/** Record classes deriving from `NetworkManagement`, which must state their compliance. */
const NETWORK_MANAGEMENT = new Set([
  "GeneralInstructionOrMessageToRoadUsers",
  "GeneralNetworkManagement",
  "ReroutingManagement",
  "RoadOrCarriagewayOrLaneManagement",
  "SpeedManagement",
  "WinterDrivingManagement",
]);

/** Record classes deriving from `OperatorAction`, which may state the action's status. */
const OPERATOR_ACTIONS = new Set([
  ...NETWORK_MANAGEMENT,
  "ConstructionWorks",
  "MaintenanceWorks",
  "RoadsideAssistance",
]);

/** The kernel's action statuses as `OperatorActionStatusEnum`. */
const ACTION_STATUS: Readonly<Record<NonNullable<Effect["actionStatus"]>, string>> = {
  requested: "requested",
  approved: "approved",
  being_implemented: "beingImplemented",
  implemented: "implemented",
  rejected: "rejected",
  termination_requested: "terminationRequested",
  being_terminated: "beingTerminated",
};

/** Record classes deriving from `Roadworks`. */
const ROADWORKS = new Set(["ConstructionWorks", "MaintenanceWorks"]);

export interface RecordHeader {
  id: string;
  version: string;
  time: string;
  probability: string | DatexRec;
  /** The situation's informant, which every record states as its own source. */
  source?: DatexRec;
}

export interface RecordBody {
  validity: Validity;
  location: DatexRec;
  /** The geometry of the record's place, whose zone the reader reads its periods' times of day in. */
  geometry: unknown;
  /**
   * What only the leading record carries: severity, the cause, and the public
   * comments (the headline, then the description and any other comment).
   */
  lead?: {
    severity?: string;
    cause?: string;
    comments: DatexComment[];
  };
  impact?: DatexRec;
  /** A delay's supplement to the leading record: its impact and, on abnormal traffic, its queue. */
  supplement?: DelaySupplement;
  compliance?: string;
  actionStatus?: Effect["actionStatus"];
  /** A network management measure's `applicableForTrafficDirection`. */
  trafficDirection?: string;
  /** The vehicles a network management measure applies to, when not every vehicle. */
  vehicles?: DatexRec;
  /** What roadworks say of the works before their discriminator. */
  works?: DatexRec;
  detail?: DatexRec;
}

/**
 * A record of `code` (`Class` or `Class:discriminator`) in schema order: the
 * situation record's elements up to its location, then the class's own —
 * an operator action's status, compliance and the traffic direction for
 * network management, the works' own elements for roadworks, the
 * discriminator and `detail`.
 */
export function record(code: string, header: RecordHeader, body: RecordBody): DatexRec {
  const [cls, value] = code.split(":") as [string, string | undefined];
  const discriminator = datexDiscriminator(cls);
  const { lead, supplement } = body;
  const impact: DatexRec = {
    ...(supplement?.capacity !== undefined ? { "sit:capacityRemaining": supplement.capacity } : {}),
    ...body.impact,
    ...(supplement?.delays !== undefined ? { "sit:delays": supplement.delays } : {}),
  };
  return {
    "@_xsi:type": `sit:${cls}`,
    "@_id": header.id,
    "@_version": header.version,
    "sit:situationRecordCreationTime": header.time,
    "sit:situationRecordVersionTime": header.time,
    "sit:probabilityOfOccurrence": header.probability,
    ...(lead?.severity ? { "sit:severity": lead.severity } : {}),
    ...(header.source ? { "sit:source": header.source } : {}),
    "sit:validity": buildValidity(body.validity, header.time, body.geometry),
    ...(Object.keys(impact).length > 0 ? { "sit:impact": impact } : {}),
    ...(lead?.cause ? { "sit:cause": { "sit:causeType": lead.cause } } : {}),
    ...(lead?.comments.length ? { "sit:generalPublicComment": lead.comments.map(comment) } : {}),
    "sit:locationReference": body.location,
    ...(OPERATOR_ACTIONS.has(cls) && body.actionStatus !== undefined
      ? { "sit:operatorActionStatus": ACTION_STATUS[body.actionStatus] }
      : {}),
    ...(NETWORK_MANAGEMENT.has(cls)
      ? {
          "sit:complianceOption": COMPLIANCE[body.compliance ?? "unknown"] ?? COMPLIANCE["unknown"],
          ...(body.trafficDirection !== undefined
            ? { "sit:applicableForTrafficDirection": body.trafficDirection }
            : {}),
          ...(body.vehicles !== undefined
            ? { "sit:forVehiclesWithCharacteristicsOf": body.vehicles }
            : {}),
        }
      : {}),
    ...(ROADWORKS.has(cls) ? body.works : {}),
    ...(value && discriminator ? { [`sit:${discriminator}`]: value } : {}),
    ...body.detail,
    ...(cls === "AbnormalTraffic" && supplement?.queueLength !== undefined
      ? { "sit:queueLength": supplement.queueLength }
      : {}),
  };
}
