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
import { expiryOf } from "./record-rows.js";
import { writeObservationsIn } from "./write-observations.js";
import {
  DECIDED_TOMBSTONE_REASONS,
  deadlineOf,
  loadRecords,
  REVISION_COLUMNS,
  type Rejection,
  revisionRow,
  storeRecords,
  unchangedOwn,
  type WriteContext,
} from "./write-records.js";

type Rec = Record<string, unknown>;

/**
 * One record to write on its own: a `draft` the write seam seals here (a
 * crowd report being landed), or a `stored` record its own instance already
 * sealed (a peer's record being admitted), kept with that instance's
 * revision. A stored record `asStated` is its instance's present state,
 * which replaces the copy held whatever their revisions (the copy came from
 * a history that instance no longer has); the caller makes sure nothing
 * newer landed since it compared the two.
 */
export type RecordInput = { draft: Rec } | { stored: Rec; asStated?: boolean };

export type WriteRecordResult =
  | {
      /**
       * `stale`: a stored record no newer than the one kept. `refreshed`: a
       * stored record at the kept revision with another expiry, which is all
       * that is taken from it — its instance moved the lifetime (a crowd
       * report's evidence) without a new revision. `foreign`: a stored record
       * whose id another instance's record already holds — two instances
       * ingesting one feed mint the same ids, and each keeps its own.
       */
      status: "created" | "updated" | "restored" | "unchanged" | "refreshed" | "stale" | "foreign";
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
  const record = "draft" in input ? input.draft : input.stored;
  return publishSources(sql, [sourceOf(record)], (publication) =>
    writeRecordIn(publication, input, ctx),
  );
}

/** The source a record names; one without a source is locked and refused under its absence. */
const sourceOf = (record: Rec): string =>
  String((record["provenance"] as Rec | undefined)?.["sourceId"]);

/**
 * Writes one record inside the caller's transaction, which publishes its
 * source. A draft whose content
 * the stored record already has writes nothing; otherwise it is sealed with
 * the next revision. A stored record is validated as it is and written only
 * when its revision is newer than the stored one, so a peer's late or
 * repeated delivery changes nothing but the expiry, and never over a record
 * another instance wrote, nor over a copy rejected or superseded here. A
 * copy that expired here kept the peer's revision, so a delivery at that
 * revision with a lifetime the peer moved, and not yet over, restores it. A
 * stored record `asStated` skips only the revision comparison: it is written
 * over the copy even when its revision is not newer, still never over another
 * instance's record nor over a copy rejected or superseded here, and the
 * copy's history rows at or above its revision go first (they belong to the
 * history it replaces, and the revision's own row is written again). An
 * observation goes to its series.
 */
export async function writeRecordIn(
  publication: SourcePublication,
  input: RecordInput,
  ctx: Omit<WriteContext, "complete">,
): Promise<WriteRecordResult> {
  const { tx } = publication;
  const record = "draft" in input ? input.draft : input.stored;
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
  if (cls === "observation") return writeObservation(publication, input, ctx, id);

  const [existing] = await tx.unsafe<
    {
      content_hash: string;
      revision: number;
      tombstoned: boolean;
      record: Rec;
      expires_at: Date | null;
      instance_id: string;
      tombstone_reason: string | null;
    }[]
  >(
    `SELECT content_hash, revision, tombstoned_at IS NOT NULL AS tombstoned, record, expires_at,
            instance_id, tombstone_reason
       FROM conditions.${cls} WHERE id = $1`,
    [id ?? ""],
  );

  const sourceId = sourceOf(record);
  let sealed: Rec;
  if ("draft" in input) {
    let hash: string;
    try {
      hash = contentHash(input.draft);
    } catch (err) {
      return reject(cls, id, (err as Error).message);
    }
    if (existing && unchangedOwn(existing, hash, ctx.instanceId)) {
      if (expiryOf(input.draft) !== (existing.expires_at?.getTime() ?? null)) {
        await moveDeadlines(publication, sourceId, cls, [deadlineOf(input.draft)]);
      }
      return {
        status: "unchanged",
        class: cls,
        id: id ?? (existing.record["id"] as string),
        revision: existing.revision,
      };
    }
    const result = sealRecord(ctx.registry, input.draft, {
      instanceId: ctx.instanceId,
      revision: (existing?.revision ?? 0) + 1,
      recordedAt: ctx.now,
    });
    if (!result.ok) return { status: "rejected", class: cls, id, issues: result.issues };
    sealed = result.value;
  } else {
    const result = ctx.registry.validate(input.stored);
    if (!result.ok) return { status: "rejected", class: cls, id, issues: result.issues };
    sealed = result.value;
    const sealedId = id ?? (sealed["id"] as string);
    const instanceId = (sealed["provenance"] as Rec)["instanceId"];
    if (existing && existing.instance_id !== instanceId) {
      return { status: "foreign", class: cls, id: sealedId, revision: existing.revision };
    }
    if (existing?.tombstone_reason && DECIDED_TOMBSTONE_REASONS.has(existing.tombstone_reason)) {
      return { status: "stale", class: cls, id: sealedId, revision: existing.revision };
    }
    const asStated = "asStated" in input && input.asStated === true;
    if (existing && !asStated && existing.revision >= (sealed["revision"] as number)) {
      const expiry = expiryOf(sealed);
      if (existing.revision === sealed["revision"] && expiry !== expiryOf(existing.record)) {
        if (!existing.tombstoned) {
          await moveDeadlines(publication, sourceId, cls, [deadlineOf(sealed)]);
          return { status: "refreshed", class: cls, id: sealedId, revision: existing.revision };
        }
        // A copy that expired here, at the revision the peer has since moved
        // the lifetime of, is live again; its revision already has its row.
        if (
          existing.tombstone_reason === "expired" &&
          sealed["tombstone"] === undefined &&
          (expiry === null || expiry > Date.parse(ctx.now))
        ) {
          await storeOne(publication, cls, sealed, ctx);
          return { status: "restored", class: cls, id: sealedId, revision: existing.revision };
        }
      }
      // The peer withdrew the record at this revision without changing it
      // (its source turned restricted, or the crowd withdrew a report) and
      // sends it again: the copy is live again as it was.
      if (
        existing.revision === sealed["revision"] &&
        existing.tombstone_reason === "withdrawn" &&
        sealed["tombstone"] === undefined
      ) {
        await storeOne(publication, cls, sealed, ctx);
        return { status: "restored", class: cls, id: sealedId, revision: existing.revision };
      }
      return { status: "stale", class: cls, id: sealedId, revision: existing.revision };
    }
    if (existing && asStated) {
      await tx.unsafe(
        `DELETE FROM conditions.${cls}_revision WHERE ${cls}_id = $1 AND revision >= $2`,
        [sealedId, sealed["revision"] as number],
      );
    }
  }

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
  const previous = await loadRecords(publication.tx, cls, [sealed["id"] as string]);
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
  input: RecordInput,
  ctx: Omit<WriteContext, "complete">,
  id: string | undefined,
): Promise<WriteRecordResult> {
  const record = "draft" in input ? input.draft : input.stored;
  const rejected: Rejection[] = [];
  const sourceId = sourceOf(record);
  const counts = await writeObservationsIn(
    publication,
    sourceId,
    [record],
    { ...ctx, complete: false },
    rejected,
    "draft" in input ? "draft" : "stored",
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
  const status =
    counts.unchanged > 0
      ? "unchanged"
      : counts.latest > 0 || counts.history > 0
        ? "updated"
        : "stale";
  return { status, class: "observation", id: id ?? (record["id"] as string), revision: 1 };
}

function reject(cls: RevisionedClass, id: string | undefined, message: string): WriteRecordResult {
  return { status: "rejected", class: cls, id, issues: [{ path: [], code: "custom", message }] };
}
