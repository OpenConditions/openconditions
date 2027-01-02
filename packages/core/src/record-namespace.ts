import { parseRecordId, type RecordClass } from "@openconditions/model";

/** The source id of every crowd row: each instance has one of its own. */
export const CROWD_SOURCE_ID = "crowd";

/**
 * Why `id` is not one of a record of `cls` that `instanceId` may publish as
 * its source `sourceId`; undefined when it is. An id is the key a record is
 * stored and found under, so a record is its source's only if its id is in the
 * source's namespace. The crowd's reports are in the namespace of the instance
 * that took them. What is stored here and what a peer sends are held to it alike.
 */
export function foreignId(
  id: unknown,
  cls: RecordClass,
  sourceId: string,
  instanceId: string,
): string | undefined {
  const namespace = sourceId === CROWD_SOURCE_ID ? instanceId : sourceId;
  const parts = typeof id === "string" ? parseRecordId(id) : null;
  if (parts === null) return `${String(id)} is no record id`;
  return parts.class === cls && parts.namespace === namespace
    ? undefined
    : `its id ${String(id)} is not one of ${namespace}`;
}
