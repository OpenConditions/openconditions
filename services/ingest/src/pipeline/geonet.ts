import { GEONET_COVERAGE_MS, GEONET_EVENT } from "@openconditions/hazards/descriptor";
import type { AcquisitionDescriptor } from "@openconditions/importer-contract";
import { AcquisitionPort, type CatalogFeed } from "@openconditions/ingest-framework";
import { sourceRecordId } from "@openconditions/model";
import { tombstoneRecords, writeSnapshotIn } from "@openconditions/storage";
import type postgres from "postgres";
import { WorkSuperseded } from "../authority/permit.js";
import type { ImporterRunner } from "../importers/runner.js";
import type { RawArchive } from "../raw/archive.js";
import { rawTierFor } from "../raw/tiers.js";
import { type Checkpoint, readCheckpoint, runCheckpointed } from "./checkpoint.js";
import { stampAttribution, type WriteModel } from "./publish.js";
import type { PollAttempt, RunResult } from "./run-types.js";
import { recordAttempt, type SourcePollOutcome, upsertSourceStatus } from "./source-status.js";

/** The published events one poll may follow. */
const MAX_RETAINED = 512;

interface GeonetDeps {
  sql: postgres.Sql;
  fetch: typeof fetch;
  model: WriteModel;
  signal?: AbortSignal;
  raw?: RawArchive;
  importers?: ImporterRunner;
}

/** Publication and durable coverage state commit together. Failed acquisition never moves the cursor. */
export async function runGeonet(
  src: CatalogFeed,
  acquisition: AcquisitionDescriptor,
  deps: GeonetDeps,
  attempt: PollAttempt,
): Promise<RunResult> {
  const started = Date.now();
  const { at } = attempt;
  try {
    const { counts, outcome } = await poll(src, acquisition, deps, attempt);
    return {
      count: counts.created + counts.restored + counts.updated,
      durationMs: Date.now() - started,
      outcome,
    };
  } catch (err) {
    if (err instanceof WorkSuperseded || deps.signal?.aborted) throw err;
    const error = err instanceof Error ? err.message : String(err);
    await recordAttempt(attempt, {
      freshnessWindowSec: src.freshnessWindowSec,
      outcome: "error",
      attemptAt: at,
      error,
    });
    return { count: 0, durationMs: Date.now() - started, error };
  }
}

async function poll(
  src: CatalogFeed,
  acquisition: AcquisitionDescriptor,
  deps: GeonetDeps,
  attempt: PollAttempt,
) {
  const { id: fetchId, at, permit } = attempt;
  const held = await readCheckpoint(deps.sql, src.id);
  if (held && Date.parse(at) <= Date.parse(held.asOf))
    throw new Error("GeoNet stale acquisition time");
  const rows = await deps.sql<{ id: string }[]>`
    SELECT record #>> '{provenance,recordId}' AS id FROM conditions.situation
     WHERE source_id = ${src.id} AND tombstoned_at IS NULL AND expires_at > ${at}::timestamptz
     LIMIT ${MAX_RETAINED + 1}`;
  if (rows.length > MAX_RETAINED) throw new Error("GeoNet retained-event budget exhausted");
  const retained = rows.map((r) => r.id);
  const signal = AbortSignal.any([
    AbortSignal.timeout(acquisition.timeoutSec * 1000),
    ...(deps.signal ? [deps.signal] : []),
  ]);
  const { raw } = deps;
  const tier = rawTierFor(src, "feed");
  const fetchedAt = new Date(at);
  const port = new AcquisitionPort({
    limits: acquisition,
    fetch: deps.fetch,
    signal,
    now: () => fetchedAt.getTime(),
    capture: async (payload, body) => {
      if (!raw || !tier) return;
      const { url } = payload;
      await raw.capture({ sourceId: src.id, fetchId, fetchedAt, tier, url, permit }, body, payload);
    },
  });
  return runCheckpointed({
    src,
    deps,
    attempt,
    held,
    facts: { fetchedAt: at, retained },
    port,
    signal,
    check({ state, output }, { answers, operations }) {
      checkRevisions(held, state, { at, retained });
      const answered = new Map(
        answers.flatMap(({ request, status }) =>
          request.operation === "detail" ? [[String(request.arguments["item"]), status]] : [],
        ),
      );
      for (const draft of output.situations) {
        const { recordId } = draft["provenance"] as { recordId?: unknown };
        if (answered.get(String(recordId)) !== 200)
          throw new Error(`GeoNet ${recordId} is published without its detail`);
      }
      // An empty answer is no statement: what ends an event names it.
      for (const id of output.ended ?? []) {
        const stated =
          answered.get(id) === 200 || operations.occurs(id, GEONET_EVENT, ["window", "state"]);
        if (!answered.has(id) || !stated)
          throw new Error(`GeoNet ${id} is ended without an answer that says so`);
      }
      return { from: new Date(Date.parse(at) - GEONET_COVERAGE_MS).toISOString(), until: at };
    },
    async publish(publication, { output }) {
      const { tx } = publication;
      const payloadHashes = port.answers
        .filter(({ body }) => body !== undefined)
        .map((answer) => port.payloadOf(answer).sha256);
      const ctx = {
        ...deps.model,
        now: at,
        complete: false,
        fetchId,
        payloadHashes,
        captureEvidence: "acquired" as const,
      };
      const drafts = output.situations.map((d) => stampAttribution(d, src, new Date(at)));
      const summary = await writeSnapshotIn(publication, src.id, { situations: drafts }, ctx);
      if (summary.rejected.length) throw new Error("GeoNet canonical validation rejected a record");
      const terminal = (output.ended ?? []).map((id) => sourceRecordId("situation", src.id, id));
      const ended = await tx<{ id: string }[]>`
        SELECT id FROM conditions.situation
         WHERE source_id = ${src.id} AND tombstoned_at IS NULL AND id = ANY(${terminal}::text[])`;
      const end = (found: readonly { id: string }[], reason: "withdrawn" | "expired") =>
        tombstoneRecords(
          publication,
          src.id,
          "situation",
          found.map((r) => r.id),
          reason,
          ctx,
          summary,
        );
      await end(ended, "withdrawn");
      const expired = await tx<{ id: string }[]>`
        SELECT id FROM conditions.situation
         WHERE source_id = ${src.id} AND tombstoned_at IS NULL AND expires_at <= ${at}::timestamptz`;
      await end(expired, "expired");
      const [live] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM conditions.situation
         WHERE source_id = ${src.id} AND tombstoned_at IS NULL`;
      const n = live?.n ?? 0;
      const outcome: SourcePollOutcome = n > 0 ? "changed" : "complete_empty";
      const counts = summary.counts.situation;
      return {
        result: { counts, outcome },
        terminal: await upsertSourceStatus(tx, src.id, {
          freshnessWindowSec: src.freshnessWindowSec,
          outcome,
          attemptAt: at,
          attemptId: fetchId,
          networkValidated: true,
          payloadHashes,
          publication: {
            activeEvents: n,
            rowCount: n,
            inserted: counts.created + counts.restored,
            updated: counts.updated,
            deleted: ended.length,
            rejected: 0,
          },
        }),
      };
    },
  });
}

type Revisions = Record<
  string,
  { feature?: { properties?: Record<string, unknown> }; solution?: { time?: unknown } }
>;
const readRevisions = ({ data }: { data: Uint8Array }): Revisions =>
  JSON.parse(Buffer.from(data).toString("utf8")) as Revisions;

/**
 * Refuses a state that would let an older answer pass for the newest one: no
 * event's clock runs back, and none is forgotten while it is published or lies
 * in the coverage.
 */
function checkRevisions(
  held: Checkpoint | undefined,
  next: { data: Uint8Array },
  { at, retained }: { at: string; retained: readonly string[] },
): void {
  if (held === undefined) return;
  const published = new Set(retained);
  const now = readRevisions(next);
  for (const [id, prior] of Object.entries(readRevisions(held))) {
    const clockOf = (r: Revisions[string] | undefined) =>
      Date.parse(String(r?.feature?.properties?.["modificationTime"]));
    const kept = now[id];
    if (kept === undefined) {
      const origin = Date.parse(
        String(prior.solution?.time ?? prior.feature?.properties?.["time"]),
      );
      if (published.has(id) || origin + GEONET_COVERAGE_MS > Date.parse(at))
        throw new Error(`GeoNet proposed state forgets ${id}`);
    } else if (clockOf(kept) < clockOf(prior)) {
      throw new Error(`GeoNet proposed state takes ${id} back to an older revision`);
    }
  }
}
