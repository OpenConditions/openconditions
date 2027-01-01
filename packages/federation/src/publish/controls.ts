import type { RecordClass } from "@openconditions/model";
import {
  CONTROL_PAGE_LIMIT,
  type ControlsPage,
  type ControlsRequest,
  type EventPosition,
  LAST_ORDINAL,
} from "../contract/messages.js";
import { classesOf } from "../contract/selection.js";
import {
  type Answered,
  envelope,
  type GrantRow,
  type PublisherContext,
  refusal,
  resolveGrant,
} from "./grants.js";

/**
 * Where a grant's holder goes on reading erasures. What was erased by the
 * time the grant was first made was gone from everything its holder could
 * read, so there is nothing to say of it.
 */
export const controlsFrom = (grant: GrantRow, read: EventPosition | undefined): EventPosition => {
  const since = Number(grant.since_version);
  return read !== undefined && read.version > since
    ? read
    : { version: since, ordinal: LAST_ORDINAL };
};

/**
 * The erasures of a grant's source, in order, each by the place of the erased
 * record. They are read apart from everything else, so no history and no page
 * ever stands in front of one, and a grant that ended is still told of them.
 * Every one of a class the grant covers is told, whether the record was in the
 * grant or not: who holds it has its place, and the place alone is no name.
 */
export async function readControls(
  ctx: PublisherContext,
  audience: string,
  request: ControlsRequest,
  limit = CONTROL_PAGE_LIMIT,
): Promise<Answered<ControlsPage>> {
  return ctx.sql.begin("isolation level repeatable read read only", async (tx) => {
    const resolved = await resolveGrant(tx, ctx, audience, {
      grant: request.grant,
      generation: 0,
      epoch: request.epoch,
    });
    const head = await envelope(tx, ctx, audience);
    const { grant } = resolved;
    if (grant === undefined) {
      return { ok: false, refusal: refusal(head, request.grant, unknownGrant) };
    }
    // Places and positions of another history say nothing in this one.
    if (!resolved.ok && resolved.reason === "epoch") {
      return { ok: false, refusal: refusal(head, request.grant, resolved) };
    }
    const after = controlsFrom(grant, request.after);
    const rows = await tx<
      { version: string; ordinal: number; record_class: RecordClass; position: string }[]
    >`
      SELECT e.version::text AS version, e.ordinal, e.record_class, e.position::text AS position
        FROM conditions.federation_erasure e
       WHERE e.source_id = ${grant.source_id}
         AND e.record_class = ANY(${classesOf(grant.selection)}::text[])
         AND (e.version, e.ordinal) > (${after.version}::bigint, ${after.ordinal}::integer)
       ORDER BY e.version, e.ordinal LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const more = rows.length > limit;
    const value: ControlsPage = {
      type: "ControlsPage",
      ...head,
      grant: grant.id,
      epoch: request.epoch,
      controls: page.map((row) => ({
        at: { version: Number(row.version), ordinal: row.ordinal },
        kind: "erase",
        class: row.record_class,
        position: Number(row.position),
      })),
      through:
        last === undefined
          ? after
          : { version: Number(last.version), ordinal: more ? last.ordinal : LAST_ORDINAL },
      more,
    };
    return { ok: true, value };
  }) as Promise<Answered<ControlsPage>>;
}

const unknownGrant = { status: "ended", reason: "unknown" } as const;
