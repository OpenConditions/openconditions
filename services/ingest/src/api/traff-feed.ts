import { createHash } from "node:crypto";
import { diffById, situationTraffMessages } from "@openconditions/publishers";
import { type ApiContext, egress, licensesOf, type Rec } from "./route-context.js";
import { CompleteFeedTooLargeError, readCompletePublicSnapshot } from "./traff.js";
import { matchesTraff, type TraffFilter } from "./traff-request.js";

interface Sent {
  parent: string;
  bounds: [number, number, number, number];
  roadClass?: string;
  signature: string;
  received: string;
  expires: string;
  updated: string;
  refresh?: number;
}

export type TraffHistory = ReadonlyMap<string, Sent>;

// These timestamps are canonical UTC strings with whole-second precision.
function latest(first: string, ...rest: (string | undefined)[]) {
  let value = first;
  for (const time of rest) if (time && time > value) value = time;
  return value;
}

function wireTime(milliseconds: number) {
  return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Memory accounting includes both IDs (variable length) and fixed metadata. */
export const MAX_HISTORY_BYTES = 64 * 1024 * 1024;
const CHECKPOINT_MS = 3600_000;

type MessageXml = ReturnType<typeof situationTraffMessages>[number]["xml"];

function updateTiming(xml: MessageXml, old: Sent | undefined, milliseconds: number, now: string) {
  // CoMaps requires an expiry even for open-ended messages. Renew the
  // checkpoint halfway through its lifetime, without churning every poll.
  let refresh: number | undefined;
  if (!xml["@_expiration_time"]) {
    refresh =
      old?.refresh && old.refresh > milliseconds + CHECKPOINT_MS / 2
        ? old.refresh
        : milliseconds + CHECKPOINT_MS;
    xml["@_expiration_time"] = wireTime(refresh);
  }
  const received = old?.received ?? xml["@_receive_time"];
  xml["@_receive_time"] = received;
  const signature = createHash("sha256").update(JSON.stringify(xml)).digest("base64");
  // A projection (for example a phase ending) may change without a new
  // upstream timestamp. Preserve the source timestamp on the first feed.
  if (old && xml["@_update_time"] <= old.updated) {
    xml["@_update_time"] = old.signature === signature || old.updated > now ? old.updated : now;
  }
  const expires = latest(xml["@_expiration_time"], xml["@_end_time"], old?.expires);
  return { received, signature, expires, updated: xml["@_update_time"], refresh };
}

export async function readTraffFeed(
  ctx: Pick<ApiContext, "sql" | "now" | "deps">,
  filters: TraffFilter[],
  previous: TraffHistory,
  at: Date,
) {
  // A client leaving an area isn't a withdrawal by the source. Keep the
  // intersection for diffing and send a full first version for newly added areas.
  const before = new Map([...previous].filter(([, sent]) => matchesTraff(filters, sent)));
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
  const records = egress(read.records, "public");
  const now = wireTime(at.getTime());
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
          ...updateTiming(xml, old, at.getTime(), now),
        };
        yield { id, state, xml };
      }
    }
  }
  const { changed, removed, next } = diffById(
    before,
    selected(),
    (m) => m.id,
    (m) => m.state,
    (a, b) => a.signature === b.signature,
  );
  const messages: Rec[] = changed.map((m) => m.xml);
  for (const id of removed) {
    const old = before.get(id);
    if (!old) throw new Error("Missing TraFF cancellation metadata");
    messages.push({
      "@_id": id,
      "@_receive_time": old.received,
      "@_update_time": latest(now, old.updated),
      "@_expiration_time": latest(now, old.expires),
      "@_cancellation": "true",
    });
  }
  return { messages, next, bytes, licenses: licensesOf(records) };
}
