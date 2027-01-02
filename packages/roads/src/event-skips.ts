import {
  keepPart,
  keepStored,
  type RecordSkipReason,
  recordEnded,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import { sourceRecordId } from "@openconditions/model";

/** An event's own id, without the source it is prefixed with. */
export const localIdOf = (sourceId: string, eventId: string): string =>
  eventId.startsWith(`${sourceId}:`) ? eventId.slice(sourceId.length + 1) : eventId;

const storedAs = (sourceId: string, localId: string) =>
  sourceRecordId("situation", sourceId, localId);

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
    if (situationId) {
      // It may be any of the situation's records, and the document still lists that.
      keepStored(sourceId, storedAs(sourceId, situationId), 0);
      keepPart(sourceId, situationId);
    }
    return;
  }
  const own = localIdOf(sourceId, eventId);
  recordUnread(
    sourceId,
    reason,
    [own, ...(situationId ? [situationId] : [])].map((id) => storedAs(sourceId, id)),
  );
  keepPart(sourceId, own);
}

/**
 * Says that an event is over by its publisher's word, and with it the source situation it is
 * of, unless that is among the situations `listed` with records that are not.
 */
export function endEvent(
  sourceId: string,
  eventId: string,
  situationId?: string,
  listed: ReadonlySet<string | undefined> = new Set(),
): void {
  const own = localIdOf(sourceId, eventId);
  for (const id of new Set([own, situationId ?? own]))
    if (!listed.has(id)) recordEnded(sourceId, storedAs(sourceId, id), id);
}
