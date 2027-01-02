import type { JMA_CHANNELS } from "@openconditions/hazards/descriptor";
import type postgres from "postgres";
import { confirmedIndexes, jmaPort, reportHashes } from "./jma-answers.js";
import { jmaDownloadStore } from "./jma-download-store.js";
import { assertIndexes, checkLifecycle, hasGap, inForce, readLifecycle } from "./jma-lifecycle.js";
import { guardedWork } from "./run-types.js";
import type { SessionPoll, TrustedChecks } from "./session.js";

/** Names the address JMA sees, which its daily budget is counted by. */
function egressOf({ deps }: SessionPoll): string {
  const egress = (deps.env ?? process.env)["OPENCONDITIONS_JMA_EGRESS_ID"];
  if (egress?.trim()) return egress;
  throw new Error(
    "JMA: OPENCONDITIONS_JMA_EGRESS_ID must identify the shared provider-visible IP and database",
  );
}

/**
 * What JMA's polls are held to besides what every session is. A rolling index
 * can never tell which warnings are in force: the first poll says so in the
 * source's coverage, and every poll closes as partial. What ends is held against
 * the state, never against an index.
 */
export const jmaChecks: TrustedChecks = {
  before(poll) {
    egressOf(poll);
    const { product } = poll.src;
    if (product !== "quakes" && product !== "alerts") throw new Error("JMA: unsupported product");
    const coverage = (poll.deps.env ?? process.env)["OPENCONDITIONS_JMA_WARNING_COVERAGE"];
    if (product === "alerts" && coverage !== "incomplete")
      throw new Error(
        "JMA: warning activation requires authoritative bootstrap qualification; coverage incomplete",
      );
  },
  port(poll, signal) {
    const { deps, attempt, acquisition } = poll;
    return jmaPort({
      store: jmaDownloadStore(deps.sql, attempt.permit, signal),
      egress: egressOf(poll),
      limits: acquisition,
      now: () => Date.parse(deps.now()),
      signal,
      fetch: deps.fetch,
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
      work: guardedWork(deps.egress),
    });
  },
  evidence: (port) => ({
    networkValidated: confirmedIndexes(port),
    payloadHashes: reportHashes(port),
  }),
  check({ src, attempt, held }, { state, output }, { answers }, port) {
    const at = Date.parse(attempt.at);
    const gap = hasGap(held?.asOf, at);
    assertIndexes(src.product as keyof typeof JMA_CHANNELS, gap, answers);
    const next = readLifecycle(state);
    checkLifecycle(held && readLifecycle(held), next, { at, answers });
    const standing = inForce(next, at);
    assertRestated(output.situations, standing);
    return {
      partial: "JMA rolling-index coverage incomplete",
      coverage: {
        status: "incomplete",
        gap: gap || held?.coverage["gap"] === true,
        ...(src.product === "alerts"
          ? {
              initialization: held?.coverage["initialization"] ?? {
                source: src.id,
                at: attempt.at,
                coverage: "incomplete",
                method: "rolling-index-observed-reports",
                payloadHashes: reportHashes(port),
              },
            }
          : {}),
      },
      confirm: (tx) => assertNotRenamed(tx, src.id, output.situations, standing),
    };
  },
};

/**
 * The records are published as one whole, so a unit in force that is missing
 * would end the warning people see: the poll is refused instead.
 */
function assertRestated(
  drafts: readonly Record<string, unknown>[],
  standing: ReadonlySet<string>,
): void {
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
}

/** Refuses a unit in force that stands under another id: its stored record would end. */
async function assertNotRenamed(
  tx: postgres.TransactionSql,
  sourceId: string,
  drafts: readonly Record<string, unknown>[],
  standing: ReadonlySet<string>,
): Promise<void> {
  const ids = drafts.map((draft) => String(draft["id"]));
  const [renamed] = await tx<{ id: string }[]>`
    SELECT id FROM conditions.situation
     WHERE source_id = ${sourceId} AND tombstoned_at IS NULL AND NOT id = ANY(${ids}::text[])
       AND record #>> '{provenance,recordId}' = ANY(${[...standing]}::text[]) LIMIT 1`;
  if (renamed) throw new Error(`JMA: the poll would end ${renamed.id}, which is still in force`);
}
