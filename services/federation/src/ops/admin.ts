/**
 * The operator's commands for the federation, run against `DATABASE_URL` as
 * `node dist/admin.js <command>` in the image (`pnpm --filter
 * @openconditions/federation-api federation-admin <command>` in a checkout):
 *
 *  - `block <instanceId> [--reason <text>]`, `unblock <instanceId>` and
 *    `blocked`: the block list, a transport control that refuses a peer's
 *    requests from then on and leaves what it delivered as it is;
 *  - `erase <class> <recordId>`: erases a record (a GDPR request, a takedown),
 *    what is held of it here and what peers sent of it, journals the erasure for
 *    the peers it went to and keeps the record out from then on, also where
 *    nothing was held of it;
 *  - `lift <recordId>`: ends an erasure, so that the record may come back;
 *  - `origin <sourceId> <instanceId|local> [--alias <sourceId>]...`: chooses
 *    who a source is read from here, under every id it is known by. What was
 *    received of it before is hidden by the same commit; the new origin shows
 *    nothing until it was read whole;
 *  - `received`: the sources read from peers, how far each has got, what is
 *    missing, and pairs that may be one source shown twice;
 *  - `granted`: what peers were granted here.
 *
 * Each prints one line saying what it did; bad usage or a failure exits
 * non-zero. Nothing secret is read or printed.
 */
import { pathToFileURL } from "node:url";
import {
  eraseRecordWithOrigins,
  liftRecord,
} from "@openconditions/contributions-api/federation/tombstone";
import {
  coreLog,
  type RevisionedClass,
  resolveInstanceId,
  verifyInstanceId,
} from "@openconditions/core/server";
import {
  blockPeer,
  disposeBatch,
  listBlockedPeers,
  readAgain,
  suspectedOverlaps,
  switchAuthority,
  unblockPeer,
} from "@openconditions/federation";
import { requireCredential } from "@openconditions/ingest-framework";
import type { Registry } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { reconcileFederation } from "@openconditions/storage";
import postgres from "postgres";

const USAGE = `usage: federation-admin block <instanceId> [--reason <text>]
       federation-admin unblock <instanceId>
       federation-admin blocked
       federation-admin erase <situation|feature|offer> <recordId>
       federation-admin lift <recordId>
       federation-admin origin <sourceId> <instanceId|local> [--alias <sourceId>]...
       federation-admin received
       federation-admin granted`;

const ERASABLE: readonly RevisionedClass[] = ["situation", "feature", "offer"];

/** What the commands need. */
export interface AdminDeps {
  sql: postgres.Sql;
  registry: Registry;
  /** This instance's id, as the service resolves it. */
  instanceId: string;
  /** Who a block is recorded as made by. */
  operator: string;
  now: () => string;
  out: (line: string) => void;
}

/** Runs one command; returns the process exit code (2 for bad usage). */
export async function runAdminCommand(args: readonly string[], deps: AdminDeps): Promise<number> {
  const [command, ...rest] = args;
  const usage = () => {
    deps.out(USAGE);
    return 2;
  };

  if (command === "block") {
    const [peerId, flag, reason, ...extra] = rest;
    if (!peerId || peerId.startsWith("-") || extra.length > 0) return usage();
    if (flag !== undefined && (flag !== "--reason" || !reason)) return usage();
    await blockPeer(deps.sql, {
      peerId,
      reason: reason ?? null,
      createdBy: deps.operator,
      now: deps.now(),
    });
    deps.out(`blocked ${peerId}${reason ? `: ${reason}` : ""}`);
    return 0;
  }

  if (command === "unblock") {
    const [peerId, ...extra] = rest;
    if (!peerId || extra.length > 0) return usage();
    const blocked = (await listBlockedPeers(deps.sql)).some((peer) => peer.peerId === peerId);
    await unblockPeer(deps.sql, peerId);
    deps.out(blocked ? `unblocked ${peerId}` : `${peerId} was not blocked`);
    return 0;
  }

  if (command === "blocked") {
    if (rest.length > 0) return usage();
    const peers = await listBlockedPeers(deps.sql);
    deps.out(
      peers.length === 0
        ? "no peer is blocked"
        : `blocked: ${peers
            .map(
              (peer) =>
                `${peer.peerId} (since ${peer.createdAt.toISOString()} by ${peer.createdBy}` +
                `${peer.reason ? `: ${peer.reason}` : ""})`,
            )
            .join(", ")}`,
    );
    return 0;
  }

  if (command === "erase") {
    const [cls, recordId, ...extra] = rest;
    if (!cls || !recordId || extra.length > 0) return usage();
    if (!(ERASABLE as readonly string[]).includes(cls)) return usage();
    const { registry, instanceId } = deps;
    const now = deps.now();
    const ref = { class: cls as RevisionedClass, id: recordId };
    const { outcome, from } = await eraseRecordWithOrigins(deps.sql, ref, {
      registry,
      instanceId,
      now,
    });
    // The copies peers sent are hidden already. The service deletes them too, whoever is first.
    while (await disposeBatch(deps.sql));
    const own =
      outcome === "kept out" && from.length === 0
        ? "nothing is held of it here: kept out from now on"
        : outcome;
    deps.out(from.length > 0 ? `erased what was received from ${from.join(", ")}` : own);
    return 0;
  }

  if (command === "lift") {
    const [recordId, ...extra] = rest;
    if (!recordId || extra.length > 0) return usage();
    const lifted = await liftRecord(deps.sql, recordId);
    if (!lifted) {
      deps.out("no erasure of it stands here");
      return 1;
    }
    const origins = await readAgain(deps.sql, recordId, deps.now());
    deps.out(
      origins.length === 0
        ? "lifted: it may come back"
        : `lifted: its source is read again from ${origins.join(", ")} after the next check`,
    );
    return 0;
  }

  if (command === "origin") {
    const [sourceId, origin, ...flags] = rest;
    if (!sourceId || !origin || sourceId.startsWith("-") || flags.length % 2 !== 0) return usage();
    const aliases: string[] = [];
    for (let i = 0; i < flags.length; i += 2) {
      const alias = flags[i + 1];
      if (flags[i] !== "--alias" || !alias) return usage();
      aliases.push(alias);
    }
    if (origin === deps.instanceId) {
      deps.out(`${origin} is this instance: name it as local`);
      return 2;
    }
    const chosen = await switchAuthority(deps.sql, {
      sourceId,
      aliases,
      origin: origin === "local" ? null : origin,
      by: deps.operator,
      now: deps.now(),
    });
    const names = chosen.sources.join(", ");
    const from = origin === "local" ? "this instance's own collection" : origin;
    // Publication follows the choice immediately, before the display switches.
    if (chosen.changed) await reconcileFederation(deps.sql);
    const waiting = origin === "local" ? await localWaits(deps.sql, chosen.sources) : [];
    if (!chosen.changed) {
      if (!waiting.length) deps.out(`${names}: already read from ${from}`);
    } else {
      deps.out(
        `${names}: read from ${from} from now on; what was there before is shown until ${from} ` +
          "has been read whole, as long as it stands by itself",
      );
    }
    for (const line of waiting) deps.out(line);
    return 0;
  }

  if (command === "received") {
    if (rest.length > 0) return usage();
    for (const line of await receivedLines(deps.sql)) deps.out(line);
    return 0;
  }

  if (command === "granted") {
    if (rest.length > 0) return usage();
    const grants = await deps.sql<
      { audience: string; source_id: string; selection: unknown; expires_at: Date }[]
    >`
      SELECT audience, source_id, selection, expires_at FROM conditions.federation_grant
       WHERE closed_at IS NULL ORDER BY audience, source_id`;
    if (grants.length === 0) deps.out("no peer holds a grant");
    for (const g of grants) {
      deps.out(
        `${g.audience}: ${g.source_id} until ${g.expires_at.toISOString()} ${JSON.stringify(g.selection)}`,
      );
    }
    return 0;
  }

  return usage();
}

/** Show each approved bulk alias still needed by settle_authority, even after the peer lapses. */
async function localWaits(sql: postgres.Sql, sources?: string[]): Promise<string[]> {
  const waits = await sql<{ logical_id: string; source_id: string; blocked: string | null }[]>`
    SELECT a.logical_id, a.source_id, f.blocked
      FROM conditions.source_authority a
      JOIN conditions.source_approval f ON f.source_id = a.source_id AND f.review IS NOT NULL
      JOIN conditions.source s ON s.id = a.source_id AND s.access_mode = 'bulk'
      LEFT JOIN conditions.source_status p ON p.source = a.source_id
     WHERE a.origin IS NULL AND a.shown_generation < a.generation
       AND (${sources ?? null}::text[] IS NULL OR a.source_id = ANY(${sources ?? null}::text[]))
       AND (p.accepted_finished_at IS NULL
         OR LEAST(p.accepted_finished_at,p.accepted_readings_at,p.accepted_offers_at,p.accepted_records_at) < a.chosen_at)
     ORDER BY a.logical_id, a.source_id`;
  return waits.map(({ logical_id, source_id, blocked }) => {
    const wait = `${logical_id} awaits a complete local poll of ${source_id}`;
    if (!blocked) return wait;
    const hint =
      blocked === "paused"
        ? "check the pause version and resume the feed"
        : blocked === "unused"
          ? "choose a use the feed can serve"
          : "check the feed status";
    return `${wait} (${blocked}). In ingest, ${hint} or deselect the feed if it is no longer needed.`;
  });
}

/** One line for each source read from a peer, then one for each pair that may be one source. */
async function receivedLines(sql: postgres.Sql): Promise<string[]> {
  const grants = await sql<
    {
      source_id: string;
      origin: string;
      state: string;
      reason: string | null;
      walked_at: Date | null;
      polled_at: Date | null;
      refused: number;
      missing: number;
      gaps: number;
      members: number;
      expired: boolean;
      silent: boolean;
      no_history: boolean;
      transferring: boolean;
      unread: { since: string; why: string } | null;
    }[]
  >`
    SELECT g.source_id, g.origin, g.state, g.reason, g.walked_at, g.polled_at, g.refused,
           g.walk -> 'unread' AS unread,
           g.expires_at <= conditions.trusted_now() AS expired,
           g.shown_until <= conditions.trusted_now() AS silent,
           NOT conditions.peer_source_allows(g.source_id, 'keep') AND EXISTS (
             SELECT 1 FROM jsonb_each_text(g.selection->'coverage') WHERE value='events') AS no_history,
           EXISTS (SELECT FROM conditions.source_authority a WHERE a.source_id=g.source_id AND a.origin=g.origin
             AND a.shown_generation<a.generation) AS transferring,
           (SELECT COALESCE(sum(jsonb_array_length(m.value)), 0)::int FROM jsonb_each(g.missing) m) AS missing,
           (SELECT count(*)::int FROM conditions.peer_event_gap e
             WHERE e.grant_ref = g.ref AND e.epoch = g.epoch AND e.history_revision = g.history_revision) AS gaps,
           (SELECT count(*)::int FROM conditions.peer_member m
             WHERE m.grant_ref = g.ref AND m.baseline = g.baseline
               AND NOT EXISTS (
                 SELECT FROM conditions.peer_erasure w
                 LEFT JOIN conditions.peer_record r ON r.ref=m.item AND r.class=m.class
                 LEFT JOIN conditions.peer_series s ON s.ref=m.item AND m.class='observation'
                 LEFT JOIN conditions.peer_reading d ON d.series=s.ref
                 WHERE w.origin=g.origin AND CASE WHEN m.class='observation'
                   THEN conditions.peer_reading_erased(w.digests, s.feature_id, s.template, d.reading)
                   ELSE conditions.peer_record_erased(w.digests, r.record_id, r.record) END)) AS members
      FROM conditions.peer_grant g WHERE g.state <> 'closed' OR g.reason='too_late' ORDER BY g.source_id, g.origin`;
  const at = (t: Date | null) => t?.toISOString() ?? "never";
  const lines = grants.map(
    (g) =>
      `${g.source_id} from ${g.origin}: ${g.expired ? "expired" : g.state}${g.reason === null ? "" : ` (${g.reason})`}, ` +
      (g.silent && g.state === "current" ? "hidden until the peer answers a check again, " : "") +
      (g.transferring ? "waiting for all selected scopes before display, " : "") +
      (g.no_history ? "local policy excludes event history, " : "") +
      `${g.members} records, read ${at(g.walked_at)}, source polled ${at(g.polled_at)}` +
      `${g.refused > 0 ? `, ${g.refused} not taken` : ""}` +
      `${g.missing > 0 ? `, ${g.missing} missing` : ""}` +
      `${g.gaps > 0 ? `, ${g.gaps} gaps in its events` : ""}` +
      (g.unread === null ? "" : `, changes not read since ${g.unread.since}: ${g.unread.why}`),
  );
  const pending = await sql<{ source_id: string; origin: string; missing: number }[]>`
    SELECT a.source_id,a.origin,count(*)::int AS missing
      FROM conditions.source_authority a CROSS JOIN LATERAL unnest(a.required_selections) w(hash)
      WHERE a.origin IS NOT NULL AND a.shown_generation<a.generation AND NOT EXISTS (
        SELECT FROM conditions.peer_grant g WHERE g.origin=a.origin AND g.source_id=a.source_id
          AND g.authority_generation=a.generation AND g.selection_hash=w.hash
          AND g.state<>'closed' AND g.expires_at>conditions.trusted_now())
      GROUP BY a.source_id,a.origin ORDER BY a.source_id,a.origin`;
  for (const row of pending)
    lines.push(
      `${row.source_id} from ${row.origin} awaits ${row.missing} required grants before handover`,
    );
  lines.push(...(await localWaits(sql)));
  if (lines.length === 0) lines.push("no source is read from a peer");
  for (const o of await suspectedOverlaps(sql)) {
    lines.push(
      `may be one source: ${o.sourceId} from ${o.origin ?? "this instance"} and ` +
        `${o.otherId} from ${o.otherOrigin ?? "this instance"}`,
    );
  }
  return lines;
}

/**
 * This instance's id from `env`, checked against the one the ingest service
 * sealed, as every service checks it at start: the erasure rewrites records
 * under it. Throws when no id is sealed yet or `env` names another.
 */
export async function sealedInstanceId(sql: postgres.Sql, env: NodeJS.ProcessEnv): Promise<string> {
  const instanceId = resolveInstanceId(env);
  if ((await verifyInstanceId(sql, instanceId)) === "absent") {
    throw new Error(
      "conditions.instance_identity is empty: start the ingest service once, which seals the instance id, before using federation-admin",
    );
  }
  return instanceId;
}

async function main(): Promise<void> {
  const sql = postgres(requireCredential(process.env, "DATABASE_URL"), {
    max: 1,
    onnotice: () => {},
    connection: { application_name: "openconditions-federation-admin" },
  });
  try {
    process.exitCode = await runAdminCommand(process.argv.slice(2), {
      sql,
      registry: productionRegistry(),
      instanceId: await sealedInstanceId(sql, process.env),
      operator: "federation-admin",
      now: () => new Date().toISOString(),
      out: (line) => process.stdout.write(`${line}\n`),
    });
  } finally {
    await sql.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    coreLog.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
