import type { RecordClass } from "@openconditions/model";
import { boxStanding } from "../contract/area.js";
import {
  CONTROL_PAGE_LIMIT,
  type Control,
  type ControlsPage,
  type ControlsRequest,
  type EventPosition,
  LAST_ORDINAL,
} from "../contract/messages.js";
import { admittedEvidence, PROTOCOL_VERSION, type Selection } from "../contract/selection.js";
import {
  type Answered,
  CROWD_SOURCE_ID,
  type GrantRow,
  type PublishedSource,
  type PublisherContext,
  refusal,
  resolveGrant,
  type Sql,
} from "./grants.js";

/** Who could see a record at one moment, as its events keep it. */
export interface RecordFacts {
  kind: string;
  bbox: [number, number, number, number] | null;
  evidence?: string;
}

/**
 * Whether a record of the class with these facts was in a selection: `in`,
 * `out`, or `unclear` when only the record itself would tell.
 */
export function factsStanding(
  cls: RecordClass,
  facts: RecordFacts | null,
  selection: Selection,
): "in" | "out" | "unclear" {
  if (facts === null || selection.coverage[cls] === undefined) return "out";
  if (selection.kinds !== undefined && !selection.kinds.includes(facts.kind)) return "out";
  if (
    selection.source === CROWD_SOURCE_ID &&
    !(admittedEvidence(selection) as string[]).includes(facts.evidence ?? "")
  ) {
    return "out";
  }
  const standing = boxStanding(facts.bbox, selection.area);
  return standing === "within" ? "in" : standing === "apart" ? "out" : "unclear";
}

/**
 * Whether this is another history than the one the instance began with: its
 * key is then older than the journal. Grants it made between the copy its
 * database came back from and the loss are forgotten.
 */
export async function wentBack(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ went_back: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM conditions.federation_instance_key k, conditions.federation_journal j
                    WHERE k.created_at < j.started_at) AS went_back`;
  return row?.went_back === true;
}

/**
 * Whether the grant may follow a forgotten one in a history that
 * {@link wentBack}: it was made since that began, where the events of every
 * source began anew.
 */
export const mayFollowForgotten = (grant: GrantRow, source: PublishedSource | undefined): boolean =>
  source !== undefined && Number(grant.since_version) >= source.eventFloor;

/**
 * Where a grant's holder goes on reading erasures. Whatever was erased by the
 * time the grant was first made was never given under it, and is not said,
 * unless the holder may have had it under a grant that is forgotten.
 */
export const controlsFrom = (
  grant: GrantRow,
  read: EventPosition | undefined,
  forgotten: boolean,
): EventPosition => {
  const since = Number(grant.since_version);
  if (forgotten) return read ?? { version: 0, ordinal: 0 };
  return read !== undefined && read.version > since
    ? read
    : { version: since, ordinal: LAST_ORDINAL };
};

/**
 * The erasures of a grant's source that concern its holder, in order. They
 * are read apart from everything else, so no history and no page ever stands
 * in front of one, and a grant that ended is still told of them. An erased
 * record is named only to whom it was provably given. Where that cannot be
 * proved either way the holder is told to delete everything of the grant and
 * read it anew, and is given no name. So it is for what was erased before the
 * grant was made, if its holder may have had the record under a forgotten
 * one: what that one selected nobody knows. Nothing is said of a record that
 * provably never was in the grant.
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
    const grant = resolved.grant;
    if (grant === undefined) {
      return {
        ok: false,
        refusal: refusal(ctx, audience, request.grant, { status: "ended", reason: "unknown" }),
      };
    }
    // Positions of an earlier history say nothing in this one.
    const epoch = resolved.source?.epoch ?? grant.epoch;
    const forgotten = mayFollowForgotten(grant, resolved.source) && (await wentBack(tx));
    const after = controlsFrom(
      grant,
      request.epoch === epoch ? request.after : undefined,
      forgotten,
    );
    const rows = await tx<
      {
        version: string;
        ordinal: number;
        record_class: RecordClass;
        record_id: string;
        before: (RecordFacts & { past?: RecordFacts[] }) | null;
        created_at: Date;
      }[]
    >`
      SELECT o.version::text AS version, o.ordinal, o.record_class, o.record_id, o.before, o.created_at
        FROM conditions.federation_outbox o
       WHERE o.source_id = ${grant.source_id} AND o.tombstone_reason = 'rights_revoked'
         AND (o.version, o.ordinal) > (${after.version}::bigint, ${after.ordinal}::integer)
       ORDER BY o.version, o.ordinal LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit);
    const controls: Control[] = [];
    for (const row of page) {
      const at = { version: Number(row.version), ordinal: row.ordinal };
      if (at.version <= Number(grant.since_version)) {
        controls.splice(0, controls.length, { at, kind: "repair" });
        continue;
      }
      const standings = (row.before === null ? [] : [row.before, ...(row.before.past ?? [])]).map(
        (facts) => factsStanding(row.record_class, facts, grant.selection),
      );
      if (standings.includes("in")) {
        controls.push({
          at,
          kind: "erase",
          class: row.record_class,
          id: row.record_id,
          erasedAt: row.created_at.toISOString(),
        });
      } else if (standings.includes("unclear")) {
        controls.push({ at, kind: "repair" });
      }
    }
    const last = page.at(-1);
    const more = rows.length > limit;
    const value: ControlsPage = {
      type: "ControlsPage",
      protocol: PROTOCOL_VERSION,
      origin: ctx.origin,
      audience,
      grant: grant.id,
      epoch,
      controls,
      through:
        last === undefined
          ? after
          : { version: Number(last.version), ordinal: more ? last.ordinal : LAST_ORDINAL },
      more,
    };
    return { ok: true, value };
  }) as Promise<Answered<ControlsPage>>;
}
