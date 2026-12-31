import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import {
  ensureJournalEpoch,
  JOURNAL_LAG_REWARN_MS,
  type JournalLagWatch,
  journalLagNotice,
} from "../journal.js";

const BOUND = 300;
const T0 = Date.parse("2026-10-01T10:00:00.000Z");

/** Runs the lag checks `lags` (seconds) a minute apart, collecting what each logs. */
function run(lags: number[]): (string | null)[] {
  let watch: JournalLagWatch = { warnedAt: null };
  return lags.map((lag, i) => {
    const decided = journalLagNotice(watch, lag, BOUND, T0 + i * 60_000);
    watch = decided.watch;
    return decided.notice;
  });
}

describe("journalLagNotice", () => {
  it("says nothing while the lag stays within the bound", () => {
    expect(run([0, 120, BOUND, 0])).toEqual([null, null, null, null]);
  });

  it("warns when the lag first exceeds the bound and once more every ten minutes", () => {
    expect(JOURNAL_LAG_REWARN_MS).toBe(10 * 60_000);
    const notices = run(Array.from({ length: 22 }, (_, i) => BOUND + 1 + i * 60));
    expect(notices.map((n, i) => (n === "warn" ? i : null)).filter((i) => i !== null)).toEqual([
      0, 10, 20,
    ]);
  });

  it("logs one recovery when the lag is back within the bound", () => {
    expect(run([BOUND + 1, BOUND + 61, 10, 0, BOUND + 5])).toEqual([
      "warn",
      null,
      "recovered",
      null,
      "warn",
    ]);
  });
});

it("locks out writers in a separate statement before taking the delete snapshot", async () => {
  const statements: string[] = [];
  const query = (parts: TemplateStringsArray) => {
    const statement = parts.join("?").trim();
    statements.push(statement);
    return statement.startsWith("INSERT INTO conditions.federation_journal")
      ? [{ epoch: "next" }]
      : [];
  };
  const sql = Object.assign(query, { begin: (run: (tx: typeof query) => unknown) => run(query) });
  await ensureJournalEpoch(sql as unknown as postgres.Sql, { now: new Date(T0).toISOString() });
  const copy = statements.findIndex((s) => s.startsWith("CREATE TEMP TABLE"));
  expect(statements[copy - 1]).toBe(
    "LOCK TABLE conditions.federation_outbox IN ACCESS EXCLUSIVE MODE",
  );
  // In the order a writer takes them: its source's version, then its events.
  expect(statements[copy - 3]).toBe("LOCK TABLE conditions.source_publication IN EXCLUSIVE MODE");
});
