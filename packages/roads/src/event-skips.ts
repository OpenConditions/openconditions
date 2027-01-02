import {
  keepPart,
  type RecordSkipReason,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import { sourceRecordId } from "@openconditions/model";

/** An event's own id, without the source it is prefixed with. */
export const localIdOf = (sourceId: string, eventId: string): string =>
  eventId.startsWith(`${sourceId}:`) ? eventId.slice(sourceId.length + 1) : eventId;

/**
 * Leaves out an event that cannot be read, by its own id in the feed, with the source
 * situation it belongs to where the source groups events. It may be stored under either, or
 * as one part of a situation beside others.
 */
export function skipEvent(
  sourceId: string,
  reason: RecordSkipReason,
  eventId?: string,
  situationId?: string,
): void {
  if (eventId === undefined) {
    recordSkipped(sourceId, reason);
    return;
  }
  const own = localIdOf(sourceId, eventId);
  recordUnread(
    sourceId,
    reason,
    [own, ...(situationId ? [situationId] : [])].map((id) =>
      sourceRecordId("situation", sourceId, id),
    ),
  );
  keepPart(sourceId, own);
}
