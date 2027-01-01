import { REVISIONED_CLASSES } from "@openconditions/core/server";
import type { RecordClass } from "@openconditions/model";
import type postgres from "postgres";
import {
  type CheckResult,
  type ChecksAnswer,
  type ChecksRequest,
  type EventPosition,
  LAST_ORDINAL,
} from "../contract/messages.js";
import { classesOf, eventClassesOf } from "../contract/selection.js";
import { openToken, sealToken, type WalkBase } from "../contract/token.js";
import { controlsFrom } from "./controls.js";
import {
  bindingOf,
  envelope,
  type GrantRow,
  type PublishedSource,
  type PublisherContext,
  type Resolved,
  resolveGrants,
} from "./grants.js";
import { provenApart } from "./rows.js";

/** What a check waits for of each class of a source: the last of it, where it stands. */
type Frontier = Partial<Record<RecordClass, EventPosition>>;
interface Frontiers {
  erased?: EventPosition;
  event: Frontier;
}

/** Erasures concern the whole source. Events concern only the classes selected. */
async function readFrontiers(
  tx: postgres.TransactionSql,
  sources: readonly string[],
): Promise<Map<string, Frontiers>> {
  const rows = await tx<
    {
      source: string;
      class: RecordClass | null;
      erased: [number, number] | null;
      event: [number, number] | null;
    }[]
  >`
    SELECT q.id AS source, c.class,
           CASE WHEN c.class IS NULL THEN (SELECT jsonb_build_array(e.version, e.ordinal) FROM conditions.federation_erasure e
             WHERE e.source_id = q.id
             ORDER BY e.version DESC, e.ordinal DESC LIMIT 1) END AS erased,
           CASE WHEN c.class IS NOT NULL THEN (SELECT jsonb_build_array(o.version, o.ordinal) FROM conditions.federation_outbox o
             WHERE o.source_id = q.id AND o.record_class = c.class AND o.operation <> 'erase'
             ORDER BY o.version DESC, o.ordinal DESC LIMIT 1) END AS event
      FROM unnest(${sources as string[]}::text[]) AS q(id)
     CROSS JOIN unnest(array_append(${[...REVISIONED_CLASSES]}::text[],NULL)) AS c(class)`;
  const frontiers = new Map<string, Frontiers>(sources.map((id) => [id, { event: {} }]));
  for (const row of rows) {
    const held = frontiers.get(row.source);
    if (!held) continue;
    if (row.erased) held.erased = { version: row.erased[0], ordinal: row.erased[1] };
    if (row.class && row.event)
      held.event[row.class] = { version: row.event[0], ordinal: row.event[1] };
  }
  return frontiers;
}

/** Whether anything of `classes` lies after the position read up to. */
const past = (last: EventPosition | undefined, after: EventPosition) =>
  last !== undefined &&
  (last.version > after.version ||
    (last.version === after.version && last.ordinal > after.ordinal));
const waits = (
  frontier: Frontier,
  classes: readonly RecordClass[],
  after: EventPosition,
): boolean => classes.some((cls) => past(frontier[cls], after));

/**
 * Says for each grant asked about whether what its holder last read still
 * answers for the present. It is meant to be asked often: it builds no page
 * and reads no record. A grant whose area held nothing of the source is
 * answered from the spatial index, so a source that changes every minute
 * elsewhere costs its holder one line.
 */
export async function readChecks(
  ctx: PublisherContext,
  audience: string,
  request: ChecksRequest,
): Promise<ChecksAnswer> {
  const at = ctx.now();
  const { resolved, results } = (await ctx.sql.begin(
    "isolation level repeatable read read only",
    async (tx) => {
      await tx`SET LOCAL statement_timeout = '5s'`;
      const resolved = await resolveGrants(tx, ctx, audience, request.checks);
      const frontiers = await readFrontiers(tx, [
        ...new Set(resolved.flatMap((r) => (r.grant === undefined ? [] : [r.grant.source_id]))),
      ]);
      const results: CheckResult[] = [];
      for (const [i, check] of request.checks.entries()) {
        const held = resolved[i] as Resolved;
        const { grant } = held;
        const frontier = frontiers.get(grant?.source_id ?? "") ?? { event: {} };
        const events = check.events ?? { version: 0, ordinal: 0 };
        const classes = grant === undefined ? [] : eventClassesOf(grant.selection);
        const waiting = {
          controls:
            grant !== undefined &&
            held.reason !== "epoch" &&
            past(frontier.erased, controlsFrom(grant, check.controls)),
          events:
            held.ok &&
            (waits(frontier.event, classes, events) ||
              waits(held.source.eventFloors, classes, events) ||
              classes.some((cls) => {
                const since = held.source.eventsSince[cls as keyof PublishedSource["eventsSince"]];
                const through = Math.max(
                  held.source.eventFloor,
                  since === undefined ? held.source.version : since - 1,
                );
                return (
                  through > 0 &&
                  (through > events.version ||
                    (through === events.version && events.ordinal < LAST_ORDINAL))
                );
              })),
        };
        if (held.ok && events.version > held.source.version) {
          results.push({
            grant: check.grant,
            status: "invalid",
            reason: "token",
            controls: waiting.controls,
            events: false,
          });
          continue;
        }
        results.push(
          held.ok
            ? {
                ...(await standing(tx, ctx, held.grant, held.source, check.base, at)),
                ...waiting,
                expiresAt: held.grant.expires_at.toISOString(),
              }
            : { grant: check.grant, status: held.status, reason: held.reason, ...waiting },
        );
      }
      return { resolved, results };
    },
  )) as { resolved: Resolved[]; results: CheckResult[] };
  // What was denied while the answer was made is not answered for.
  const after = await resolveGrants(ctx.sql, ctx, audience, request.checks);
  return {
    type: "ChecksAnswer",
    ...(await envelope(ctx.sql, ctx, audience)),
    checkedAt: at,
    results: results.map((result, i) => {
      const now = after[i];
      if (
        now?.ok &&
        resolved[i]?.ok &&
        now.source.restrictedRevision !== resolved[i].source.restrictedRevision
      ) {
        return {
          grant: result.grant,
          status: "stale",
          reason: "generation",
          controls: true,
          events: false,
        };
      }
      if (now === undefined || now.ok || resolved[i]?.ok !== true) return result;
      return {
        grant: result.grant,
        status: now.status,
        reason: now.reason,
        controls: result.controls,
        events: false,
      };
    }),
  };
}

async function standing(
  tx: postgres.TransactionSql,
  ctx: PublisherContext,
  grant: GrantRow,
  source: PublishedSource,
  token: string | undefined,
  at: string,
): Promise<Omit<CheckResult, "controls" | "events">> {
  const changed = { grant: grant.id, status: "changed" as const, evidence: source.evidence };
  if (token === undefined) return changed;
  const base = openToken(ctx.key, "base", bindingOf(grant), token);
  if (base === undefined) return { grant: grant.id, status: "invalid", reason: "token" };
  if (base.boundary !== null && Date.parse(base.boundary) <= Date.parse(at)) return changed;
  const unchanged = {
    grant: grant.id,
    status: "unchanged" as const,
    version: source.version,
    boundary: base.boundary,
    evidence: source.evidence,
  };
  if (base.version === source.version) return unchanged;
  if (!base.empty || base.version > source.version) return changed;
  for (const cls of classesOf(grant.selection)) {
    if (!(await provenApart(tx, cls, grant.selection))) return changed;
  }
  const moved: WalkBase = { ...base, version: source.version, at };
  return { ...unchanged, base: sealToken(ctx.key, "base", bindingOf(grant), moved) };
}
