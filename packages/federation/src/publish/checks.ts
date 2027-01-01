import type postgres from "postgres";
import type {
  CheckResult,
  ChecksAnswer,
  ChecksRequest,
  EventPosition,
} from "../contract/messages.js";
import { classesOf, eventClassesOf, PROTOCOL_VERSION } from "../contract/selection.js";
import { openToken, sealToken, type WalkBase } from "../contract/token.js";
import { controlsFrom, mayFollowForgotten, wentBack } from "./controls.js";
import {
  bindingOf,
  type GrantRow,
  type PublishedSource,
  type PublisherContext,
  type Resolved,
  readHistory,
  resolveGrants,
} from "./grants.js";
import { provenApart } from "./rows.js";

/** Where the last erasure and the last event of a source stand. */
interface Frontiers {
  erased: EventPosition | null;
  event: EventPosition | null;
}

/** The newest erasure and event of each source, each found at the end of an index. */
async function readFrontiers(
  tx: postgres.TransactionSql,
  sources: readonly string[],
): Promise<Map<string, Frontiers>> {
  const rows = await tx<
    {
      source: string;
      erased_version: string | null;
      erased_ordinal: number | null;
      event_version: string | null;
      event_ordinal: number | null;
    }[]
  >`
    SELECT q.id AS source, e.version::text AS erased_version, e.ordinal AS erased_ordinal,
           o.version::text AS event_version, o.ordinal AS event_ordinal
      FROM unnest(${sources as string[]}::text[]) AS q(id)
      LEFT JOIN LATERAL (
        SELECT version, ordinal FROM conditions.federation_outbox
         WHERE source_id = q.id AND tombstone_reason = 'rights_revoked'
         ORDER BY version DESC, ordinal DESC LIMIT 1) e ON true
      LEFT JOIN LATERAL (
        SELECT version, ordinal FROM conditions.federation_outbox
         WHERE source_id = q.id AND version IS NOT NULL
         ORDER BY version DESC, ordinal DESC LIMIT 1) o ON true`;
  const position = (version: string | null, ordinal: number | null): EventPosition | null =>
    version === null || ordinal === null ? null : { version: Number(version), ordinal };
  return new Map(
    rows.map((row) => [
      row.source,
      {
        erased: position(row.erased_version, row.erased_ordinal),
        event: position(row.event_version, row.event_ordinal),
      },
    ]),
  );
}

/** Whether `last` lies after the position read up to. */
const lies = (last: EventPosition | null | undefined, after: EventPosition): boolean =>
  last != null &&
  (last.version > after.version ||
    (last.version === after.version && last.ordinal > after.ordinal));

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
      const back = await wentBack(tx);
      const results: CheckResult[] = [];
      for (const [i, check] of request.checks.entries()) {
        const held = resolved[i] as Resolved;
        const frontier = frontiers.get(held.grant?.source_id ?? "");
        const waiting = {
          controls:
            held.grant !== undefined &&
            lies(
              frontier?.erased,
              controlsFrom(
                held.grant,
                check.controls,
                back && mayFollowForgotten(held.grant, held.source),
              ),
            ),
          events:
            held.ok &&
            check.events !== undefined &&
            eventClassesOf(held.grant.selection).length > 0 &&
            lies(frontier?.event, check.events),
        };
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
    protocol: PROTOCOL_VERSION,
    origin: ctx.origin,
    audience,
    history: await readHistory(ctx.sql),
    checkedAt: at,
    results: results.map((result, i) => {
      const now = after[i];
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
  const changed = { grant: grant.id, status: "changed" as const };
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
