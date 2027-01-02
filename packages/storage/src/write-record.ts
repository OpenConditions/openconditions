import type { RevisionedClass } from "@openconditions/core/server";
import {
  computeChangeKinds,
  contentHash,
  historyEligible,
  sealRecord,
  type ValidationIssue,
} from "@openconditions/model";
import type postgres from "postgres";
import { insertRows } from "./bulk.js";
import { updateCanonicalView } from "./canonical-view.js";
import { publishSources, type SourcePublication } from "./publication.js";
import { moveDeadlines } from "./published-rows.js";
import { foreignDraft } from "./record-ownership.js";
import { expiryOf } from "./record-rows.js";
import { writeObservationsIn } from "./write-observations.js";
import {
  deadlineOf,
  loadRecords,
  REVISION_COLUMNS,
  type Rejection,
  revisionRow,
  storeRecords,
  unchanged,
  type WriteContext,
} from "./write-records.js";

type Rec = Record<string, unknown>;

/** One record to write on its own: a draft the write seam seals here, such as a crowd report being landed. */
export interface RecordInput {
  draft: Rec;
}

export type WriteRecordResult =
  | {
      status: "created" | "updated" | "restored" | "unchanged";
      class: RevisionedClass | "observation";
      id: string;
      revision: number;
    }
  | {
      status: "rejected";
      class: RevisionedClass | "observation" | undefined;
      id: string | undefined;
      issues: readonly ValidationIssue[];
    };

/**
 * Writes one record in its own transaction, under its source's advisory
 * lock: every write to a source's records (a poll, a report, the sweep)
 * holds that lock, so none of them interleave. See {@link writeRecordIn}.
 */
export async function writeRecord(
  sql: postgres.Sql,
  input: RecordInput,
  ctx: Omit<WriteContext, "complete">,
): Promise<WriteRecordResult> {
  return publishSources(sql, [sourceOf(input.draft)], (publication) =>
    writeRecordIn(publication, input, ctx),
  );
}

/** The source a record names; one without a source is locked and refused under its absence. */
const sourceOf = (record: Rec): string =>
  String((record["provenance"] as Rec | undefined)?.["sourceId"]);

/**
 * Writes one record inside the caller's transaction, which publishes its
 * source. A draft whose content the stored record already has writes nothing;
 * otherwise it is sealed with the next revision. An observation goes to its
 * series.
 */
export async function writeRecordIn(
  publication: SourcePublication,
  input: RecordInput,
  ctx: Omit<WriteContext, "complete">,
): Promise<WriteRecordResult> {
  const { tx } = publication;
  const erasures = await publication.erasures();
  const record = erasures.withoutRelations(input.draft);
  const cls = record["class"] as RevisionedClass | "observation" | undefined;
  const id = typeof record["id"] === "string" ? record["id"] : undefined;
  if (cls !== "situation" && cls !== "feature" && cls !== "offer" && cls !== "observation") {
    return {
      status: "rejected",
      class: undefined,
      id,
      issues: [{ path: ["class"], code: "custom", message: "not a record class" }],
    };
  }
  const sourceId = sourceOf(record);
  const foreign = foreignDraft(record, cls, sourceId, ctx.instanceId);
  if (foreign !== undefined) return reject(cls, id, foreign);
  if (erasures.concern(record)) return reject(cls, id, ERASED);
  if (cls === "observation") return writeObservation(publication, record, ctx, id);

  const [existing] = await tx.unsafe<
    {
      content_hash: string;
      revision: number;
      tombstoned: boolean;
      record: Rec;
      expires_at: Date | null;
    }[]
  >(
    `SELECT content_hash, revision, tombstoned_at IS NOT NULL AS tombstoned, record, expires_at
       FROM conditions.${cls} WHERE id = $1 AND source_id = $2`,
    [id ?? "", sourceId],
  );

  let hash: string;
  try {
    hash = contentHash(record);
  } catch (err) {
    return reject(cls, id, (err as Error).message);
  }
  if (existing && unchanged(existing, hash)) {
    if (expiryOf(record) !== (existing.expires_at?.getTime() ?? null)) {
      await moveDeadlines(publication, sourceId, cls, [deadlineOf(record)]);
    }
    return {
      status: "unchanged",
      class: cls,
      id: id ?? (existing.record["id"] as string),
      revision: existing.revision,
    };
  }
  if (existing === undefined && erasures.cover(record)) return reject(cls, id, ERASED);
  const result = sealRecord(ctx.registry, record, {
    instanceId: ctx.instanceId,
    revision: (existing?.revision ?? 0) + 1,
    recordedAt: ctx.now,
  });
  if (!result.ok) return { status: "rejected", class: cls, id, issues: result.issues };
  const sealed = result.value;

  const status = existing === undefined ? "created" : existing.tombstoned ? "restored" : "updated";
  const changeKinds =
    existing !== undefined && !existing.tombstoned
      ? computeChangeKinds(ctx.registry, existing.record, sealed)
      : ["created"];
  await storeOne(publication, cls, sealed, ctx);
  if (historyEligible(sealed as unknown as Parameters<typeof historyEligible>[0])) {
    await insertRows(tx, `${cls}_revision`, REVISION_COLUMNS(cls), [
      revisionRow(cls, sealed, changeKinds),
    ]);
  }
  return {
    status,
    class: cls,
    id: id ?? (sealed["id"] as string),
    revision: sealed["revision"] as number,
  };
}

/** Stores one sealed record; a feature takes its place in the canonical view. */
async function storeOne(
  publication: SourcePublication,
  cls: RevisionedClass,
  sealed: Rec,
  ctx: Omit<WriteContext, "complete">,
): Promise<void> {
  const sourceId = sourceOf(sealed);
  const previous = await loadRecords(publication.tx, sourceId, cls, [sealed["id"] as string]);
  await storeRecords(publication, sourceId, cls, [sealed], ctx.registry, previous);
  if (cls !== "feature") return;
  await updateCanonicalView(
    publication,
    ctx.registry,
    { sourceId, featureIds: [sealed["id"] as string], observations: [] },
    ctx,
  );
}

async function writeObservation(
  publication: SourcePublication,
  record: Rec,
  ctx: Omit<WriteContext, "complete">,
  id: string | undefined,
): Promise<WriteRecordResult> {
  const rejected: Rejection[] = [];
  const sourceId = sourceOf(record);
  const counts = await writeObservationsIn(
    publication,
    sourceId,
    [record],
    { ...ctx, complete: false },
    rejected,
  );
  const firstRejected = rejected[0];
  if (firstRejected !== undefined) {
    return { status: "rejected", class: "observation", id, issues: firstRejected.issues };
  }
  await updateCanonicalView(
    publication,
    ctx.registry,
    { sourceId, featureIds: [], observations: [record] },
    ctx,
  );
  const status = counts.latest > 0 || counts.history > 0 ? "updated" : "unchanged";
  return { status, class: "observation", id: id ?? (record["id"] as string), revision: 1 };
}

/** Why a record the operator erased is not taken. */
const ERASED = "what it is about was erased here";

function reject(
  cls: RevisionedClass | "observation",
  id: string | undefined,
  message: string,
): WriteRecordResult {
  return { status: "rejected", class: cls, id, issues: [{ path: [], code: "custom", message }] };
}
