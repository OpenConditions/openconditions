import type { AcquisitionDescriptor } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { type SourcePublication, writeSnapshotIn } from "@openconditions/storage";
import { readCheckpoint, runCheckpointed } from "./checkpoint.js";
import { jmaDownloadStore } from "./jma-download-store.js";
import { JmaDownloads } from "./jma-downloads.js";
import { assertIndexes, checkLifecycle, hasGap, inForce, readLifecycle } from "./jma-lifecycle.js";
import { stampAttribution, writeContext, writeModel } from "./publish.js";
import type { PollAttempt, RunDeps, RunResult } from "./run-types.js";
import { upsertSourceStatus } from "./source-status.js";

/**
 * One poll of JMA's rolling indexes. A rolling index can never tell which
 * warnings are in force: its first poll says so in the source's coverage, and
 * every poll closes as partial. The records are restated from the state whole,
 * so what ends is held against that state, never against an index.
 */
export async function runJma(
  src: CatalogFeed,
  acquisition: AcquisitionDescriptor,
  deps: RunDeps,
  attempt: PollAttempt,
): Promise<RunResult> {
  const start = Date.now();
  const env = deps.env ?? process.env;
  const egress = env["OPENCONDITIONS_JMA_EGRESS_ID"];
  if (!egress?.trim())
    throw new Error(
      "JMA: OPENCONDITIONS_JMA_EGRESS_ID must identify the shared provider-visible IP and database",
    );
  const { product } = src;
  if (product !== "quakes" && product !== "alerts") throw new Error("JMA: unsupported product");
  const warnings = product === "alerts";
  if (warnings && env["OPENCONDITIONS_JMA_WARNING_COVERAGE"] !== "incomplete")
    throw new Error(
      "JMA: warning activation requires authoritative bootstrap qualification; coverage incomplete",
    );
  const at = Date.parse(attempt.at);
  const held = await readCheckpoint(deps.sql, src.id);
  if (held && at < Date.parse(held.asOf)) throw new Error("JMA: stale poll cannot commit");
  const signal = AbortSignal.any([
    AbortSignal.timeout(acquisition.timeoutSec * 1000),
    ...(deps.egress ? [deps.egress.signal] : []),
  ]);
  const downloads = new JmaDownloads({
    store: jmaDownloadStore(deps.sql, attempt.permit),
    egress,
    limits: acquisition,
    now: () => Date.parse(deps.now()),
    signal,
    fetch: deps.fetch,
    ...(deps.lookup ? { lookup: deps.lookup } : {}),
    ...(deps.egress ? { dispatch: deps.egress.gate } : {}),
  });
  const gap = hasGap(held?.asOf, at);
  /** What the proposed state keeps in force, once it is checked. */
  let standing: ReadonlySet<string> = new Set();
  try {
    return await runCheckpointed<RunResult>({
      src,
      deps,
      attempt,
      held,
      facts: { fetchedAt: attempt.at },
      port: downloads,
      signal,
      check({ state }, { answers }) {
        assertIndexes(product, gap, answers);
        const next = readLifecycle(state);
        checkLifecycle(held && readLifecycle(held), next, { at, answers });
        standing = inForce(next, at);
        return {
          status: "incomplete",
          gap: gap || held?.coverage["gap"] === true,
          ...(warnings
            ? {
                initialization: held?.coverage["initialization"] ?? {
                  source: src.id,
                  at: attempt.at,
                  coverage: "incomplete",
                  method: "rolling-index-observed-reports",
                  payloadHashes: downloads.payloadHashes,
                },
              }
            : {}),
        };
      },
      async publish(publication, { output }) {
        const drafts = output.situations.map((d) => stampAttribution(d, src, new Date(at)));
        await assertRestated(publication, src.id, drafts, standing);
        const summary = await writeSnapshotIn(
          publication,
          src.id,
          { situations: drafts },
          {
            ...writeContext({
              poll: { id: attempt.id, at: attempt.at, permit: attempt.permit },
              now: attempt.at,
              model: writeModel(deps.model),
            }),
            // The rolling index names what changed, never all that is in force.
            rebuilt: true,
          },
        );
        if (summary.rejected.length)
          throw new Error("JMA: canonical draft validation failed; poll rolled back");
        const counts = summary.counts.situation;
        const terminal = await upsertSourceStatus(publication.tx, src.id, {
          freshnessWindowSec: src.freshnessWindowSec,
          attemptId: attempt.id,
          attemptAt: attempt.at,
          outcome: "partial",
          networkValidated: downloads.networkValidated,
          payloadHashes: downloads.payloadHashes,
          error: "JMA rolling-index coverage incomplete",
          publication: {
            activeEvents: drafts.length,
            rowCount: drafts.length,
            inserted: counts.created + counts.restored,
            updated: counts.updated,
            deleted: counts.withdrawn,
            rejected: 0,
          },
        });
        return {
          terminal,
          result: {
            count: counts.created + counts.restored + counts.updated,
            durationMs: Date.now() - start,
            outcome: "partial",
          },
        };
      },
    });
  } finally {
    await downloads.close();
  }
}

/**
 * The trusted check on what a poll withdraws. The records are published as one
 * whole, so a unit in force that is missing, or stands under another id,
 * would end the warning people see: the poll is refused instead.
 */
async function assertRestated(
  { tx }: SourcePublication,
  sourceId: string,
  drafts: readonly Record<string, unknown>[],
  standing: ReadonlySet<string>,
): Promise<void> {
  const unitOf = (draft: Record<string, unknown>) =>
    String((draft["provenance"] as { recordId?: unknown } | undefined)?.recordId);
  const stated = new Set(drafts.map(unitOf));
  const stray = [...stated].find((unit) => !standing.has(unit));
  const missing = [...standing].find((unit) => !stated.has(unit));
  if (stray !== undefined || missing !== undefined || stated.size !== drafts.length) {
    throw new Error(
      `JMA: the records are not the units in force: ${stray ?? missing ?? "one is stated twice"}`,
    );
  }
  const ids = drafts.map((draft) => String(draft["id"]));
  const [renamed] = await tx<{ id: string }[]>`
    SELECT id FROM conditions.situation
     WHERE source_id = ${sourceId} AND tombstoned_at IS NULL AND NOT id = ANY(${ids}::text[])
       AND record #>> '{provenance,recordId}' = ANY(${[...standing]}::text[]) LIMIT 1`;
  if (renamed) throw new Error(`JMA: the poll would end ${renamed.id}, which is still in force`);
}
