import {
  keepPart,
  keepStored,
  type RecordSkipReason,
  recordEnded,
  recordOver,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import { sourceRecordId } from "@openconditions/model";

/** An event's own id, without the source it is prefixed with. */
const localIdOf = (sourceId: string, eventId: string): string =>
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

/** What is over with an event: itself, and its source situation unless that is among the `listed`. */
const overWith = (
  sourceId: string,
  eventId: string,
  situationId: string | undefined,
  listed: ReadonlySet<string | undefined>,
): string[] => {
  const own = localIdOf(sourceId, eventId);
  return [...new Set([own, situationId ?? own])].filter((id) => !listed.has(id));
};

/**
 * Says that an event is over by the word of its newest version, and with it the source
 * situation it is of, unless that is among the situations `listed` with records that are not.
 */
export function endEvent(
  sourceId: string,
  eventId: string,
  situationId?: string,
  listed: ReadonlySet<string | undefined> = new Set(),
): void {
  for (const id of overWith(sourceId, eventId, situationId, listed))
    recordEnded(sourceId, storedAs(sourceId, id), id);
}

/**
 * The same by the word of one entry of a list whose entries nobody can order, which ends none
 * that another entry names and nobody can read. `unread` is why the entry itself is left out.
 */
export function endEntry(
  sourceId: string,
  unread: RecordSkipReason | undefined,
  eventId: string,
  situationId?: string,
  listed: ReadonlySet<string | undefined> = new Set(),
): void {
  const over = overWith(sourceId, eventId, situationId, listed);
  recordOver(
    sourceId,
    over.map((id) => storedAs(sourceId, id)),
    unread,
  );
}
