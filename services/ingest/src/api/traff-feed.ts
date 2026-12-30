import { createHash } from "node:crypto";
import {
  diffById,
  hasTraffRoutingEvidence,
  situationTraffMessages,
  TRAFF_CHECKPOINT_MS,
  traffTime,
} from "@openconditions/publishers";
import { type ApiContext, egress, licensesOf, type Rec } from "./route-context.js";
import { CompleteFeedTooLargeError, readCompletePublicSnapshot } from "./traff.js";
import type { TraffClock, TraffPublication } from "./traff-clock.js";
import { matchesTraff, type TraffFilter } from "./traff-request.js";

interface Lifetime {
  received: string;
  expires: string;
  updated: string;
}

interface Sent extends Lifetime {
  parent: string;
  bounds: [number, number, number, number];
  roadClass?: string;
  signature: string;
  refresh?: number;
}

export type TraffReader = "traff" | "comaps";

export interface TraffHistory {
  active: ReadonlyMap<string, Sent>;
  inactive: ReadonlyMap<string, Lifetime>;
}

// These timestamps are canonical UTC strings with whole-second precision.
function latest(first: string, ...rest: (string | undefined)[]) {
  let value = first;
  for (const time of rest) if (time && time > value) value = time;
  return value;
}

export const MAX_HISTORY_BYTES = 64 * 1024 * 1024;

type MessageXml = ReturnType<typeof situationTraffMessages>[number]["xml"];

// Of the restrictions we emit, the pinned CoMaps reader recognises only
// these. The native interop check compares the selection against the reader
// across the registry crosswalk and the effect fixtures.
const COMAPS_RESTRICTIONS = new Set([
  "RESTRICTION_CARRIAGEWAY_CLOSED",
  "RESTRICTION_CLOSED",
  "RESTRICTION_OPEN",
  "RESTRICTION_RAMP_CLOSED",
  "RESTRICTION_SPEED_LIMIT",
]);

function readableByComaps(xml: MessageXml): boolean {
  return (
    !!xml.location["from"] &&
    !!xml.location["to"] &&
    xml.events.event.some(
      (event) =>
        event["@_class"] === "CONGESTION" ||
        event["@_class"] === "DELAY" ||
        COMAPS_RESTRICTIONS.has(event["@_type"]),
    )
  );
}

function updateTiming(
  xml: MessageXml,
  previous: Sent | Lifetime | undefined,
  publication: TraffPublication,
) {
  const { milliseconds } = publication;
  // Compute identity before adding session-specific times. Two subscribers
  // receiving the same source version must not advance one another's clocks.
  const signature = createHash("sha256").update(JSON.stringify(xml)).digest("base64");
  const old = previous && "signature" in previous ? previous : undefined;
  let refresh: number | undefined;
  if (!xml["@_expiration_time"]) {
    refresh =
      old?.refresh && old.refresh > milliseconds + TRAFF_CHECKPOINT_MS / 2
        ? old.refresh
        : milliseconds + TRAFF_CHECKPOINT_MS;
    xml["@_expiration_time"] = traffTime(refresh);
  }
  const received = previous?.received ?? xml["@_receive_time"];
  xml["@_receive_time"] = received;
  const updated =
    old?.signature === signature && old.refresh === refresh
      ? old.updated
      : publication.issue(xml["@_id"], signature, previous?.updated);
  xml["@_update_time"] = updated;
  const deadline = xml["@_expiration_time"];
  const expires = latest(
    deadline,
    xml["@_start_time"],
    xml["@_end_time"],
    updated,
    previous?.expires,
  );
  // A replacement must stay cached as long as its predecessor. If that would
  // extend a shorter open-ended restriction, bound its impact separately.
  if (
    !xml["@_end_time"] &&
    deadline < expires &&
    (!xml["@_start_time"] || xml["@_start_time"] <= deadline)
  )
    xml["@_end_time"] = deadline;
  xml["@_expiration_time"] = expires;
  return { received, signature, expires, updated, refresh };
}

export async function readTraffFeed(
  ctx: Pick<ApiContext, "sql" | "now" | "deps">,
  filters: TraffFilter[],
  clock: TraffClock,
  reader: TraffReader,
  previous?: TraffHistory,
) {
  // A client leaving an area isn't a withdrawal by the source. Keep the
  // intersection for diffing and send a full first version for newly added areas.
  const at = ctx.now();
  const publication = clock.begin(at);
  const before = new Map<string, Sent>();
  const inactive = new Map<string, Lifetime>();
  // Keep only timestamps while a receiver can still have this ID cached.
  // Never send another cancellation for a retired ID or query its old area.
  for (const [id, lifetime] of previous?.inactive ?? []) {
    if (lifetime.expires >= publication.now) inactive.set(id, lifetime);
  }
  for (const [id, sent] of previous?.active ?? []) {
    if (matchesTraff(filters, sent)) before.set(id, sent);
    else if (sent.expires >= publication.now) {
      const { received, updated, expires } = sent;
      inactive.set(id, { received, updated, expires });
    }
  }
  const boxes = filters.flatMap((f) => f.boxes ?? []);
  const read = await readCompletePublicSnapshot(ctx.sql, "TraFF", {
    at,
    ...(filters.every((f) => f.boxes)
      ? {
          spatialCandidates: {
            boxes,
            previousIds: [...new Set(Array.from(before.values(), (v) => v.parent))],
          },
        }
      : {}),
  });
  const records = egress(read.records, "public").filter(hasTraffRoutingEvidence);
  let bytes = 256 + filters.length * 256;
  function* selected() {
    for (const record of records) {
      const parent = String(record["id"]);
      for (const { xml, bounds, roadClass } of situationTraffMessages(
        ctx.deps.registry,
        record,
        at,
        undefined,
        { matchedDirections: read.matchedDirections },
      )) {
        // Filter before diffing. An unreadable replacement cannot clear a
        // cached closure, so the subscriber needs a cancellation instead.
        if (reader === "comaps" && !readableByComaps(xml)) continue;
        const id = xml["@_id"];
        const old = before.get(id);
        // The envelope can grow but never shrink for a message already delivered.
        if (old) {
          bounds[0] = Math.min(bounds[0], old.bounds[0]);
          bounds[1] = Math.min(bounds[1], old.bounds[1]);
          bounds[2] = Math.max(bounds[2], old.bounds[2]);
          bounds[3] = Math.max(bounds[3], old.bounds[3]);
        }
        if (!matchesTraff(filters, { bounds, roadClass })) continue;
        bytes += 512 + (id.length + parent.length) * 2;
        if (bytes > MAX_HISTORY_BYTES) throw new CompleteFeedTooLargeError("TraFF");

        if (roadClass) xml.location["@_road_class"] = roadClass;
        const state: Sent = {
          parent,
          bounds,
          roadClass,
          ...updateTiming(xml, old ?? inactive.get(id), publication),
        };
        inactive.delete(id);
        yield { id, state, xml };
      }
    }
  }
  const { changed, removed, next } = diffById(
    before,
    selected(),
    (m) => m.id,
    (m) => m.state,
    (a, b) => a.signature === b.signature && a.refresh === b.refresh,
  );
  const messages: Rec[] = changed.map((m) => m.xml);
  for (const id of removed) {
    const old = before.get(id);
    if (!old) throw new Error("Missing TraFF cancellation metadata");
    // An empty signature is distinct from every projected message digest.
    const updated = publication.issue(id, "", old.updated);
    const expires = latest(updated, old.expires);
    inactive.set(id, { received: old.received, updated, expires });
    messages.push({
      "@_id": id,
      "@_receive_time": old.received,
      "@_update_time": updated,
      "@_expiration_time": expires,
      "@_cancellation": "true",
    });
  }
  for (const id of inactive.keys()) bytes += 320 + id.length * 2;
  if (bytes > MAX_HISTORY_BYTES) throw new CompleteFeedTooLargeError("TraFF");
  return { messages, next: { active: next, inactive }, bytes, licenses: licensesOf(records) };
}
