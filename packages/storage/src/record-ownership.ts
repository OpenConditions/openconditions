import { parseRecordId, type RecordClass } from "@openconditions/model";
import { CROWD_SOURCE_ID } from "./publication.js";

type Rec = Record<string, unknown>;

/**
 * Why a draft is not one its source may publish, undefined when it is. A
 * reader states what it likes, and an id is the key its record is stored under:
 * one that names another source would replace that source's record, and the next
 * poll withdraw it. So the draft and its id have to be the source's own; the
 * crowd's are in the namespace of the instance that took the report. What a
 * record is about or relates to may be another source's, whose row that leaves
 * as it is.
 */
export function foreignDraft(
  draft: Rec,
  cls: RecordClass,
  sourceId: string,
  instanceId: string,
): string | undefined {
  const owner = (draft["provenance"] as Rec | undefined)?.["sourceId"];
  if (draft["class"] !== cls || owner !== sourceId) {
    return `a ${cls} draft of source ${sourceId} is expected`;
  }
  const namespace = sourceId === CROWD_SOURCE_ID ? instanceId : sourceId;
  const id = typeof draft["id"] === "string" ? parseRecordId(draft["id"]) : null;
  // One that is no record id at all is for the validation to refuse.
  return id === null || (id.class === cls && id.namespace === namespace)
    ? undefined
    : `its id ${String(draft["id"])} is not one of ${namespace}`;
}
