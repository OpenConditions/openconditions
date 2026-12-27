import { describe, expect, it } from "vitest";
import { BudgetLedger, ReleaseStore, releaseWithDp, type SpeedTuple } from "../index.js";
import { standardManifest, standardMechanism, standardParams } from "./dpFixtures.js";

describe("invariant 2: private selection, no exact-k", () => {
  const manifest = standardManifest();
  const params = standardParams();

  const dataset: SpeedTuple[] = [
    // seg-a/w1: two distinct units -> at/above the mechanism threshold (2).
    { privacyUnitId: "U1", segmentId: "seg-a", timestampMs: 1_000, speed: 100 },
    { privacyUnitId: "U2", segmentId: "seg-a", timestampMs: 1_000, speed: 120 },
    // seg-b/w1: a single unit -> below threshold, must be suppressed.
    { privacyUnitId: "U3", segmentId: "seg-b", timestampMs: 1_000, speed: 90 },
  ];

  function run() {
    const mechanism = standardMechanism(2);
    const ledger = new BudgetLedger(params.budget);
    const store = new ReleaseStore();

    const result = releaseWithDp(dataset, manifest, params, mechanism, ledger, store);
    return { result, mechanism };
  }

  it("releases a cell only when selectPartition returns released, and suppresses the rest auditably", () => {
    const { result, mechanism } = run();

    // The above-threshold cell is released; the below-threshold cell is withheld.
    expect(result.rows.map((r) => `${r.segmentId}/${r.windowId}`)).toContain("seg-a/w1");
    expect(result.rows.map((r) => `${r.segmentId}/${r.windowId}`)).not.toContain("seg-b/w1");
    expect(result.suppressed.map((s) => `${s.segmentId}/${s.windowId}`)).toContain("seg-b/w1");

    // Every public partition was evaluated (query count is data-independent).
    expect(mechanism.selectPartitionCount).toBe(4);
  });

  it("never publishes the raw contributor count as k / sample_count or a divisor", () => {
    const { result, mechanism } = run();

    expect(result.rows).toHaveLength(1);
    const row = result.rows[0]!;
    expect(row.noisySum).toBe(42); // Dividing by the two contributors would publish 21.
    expect(Object.keys(row).sort()).toEqual(["noisySum", "segmentId", "windowId"]);
    expect(row).not.toHaveProperty("k");
    expect(row).not.toHaveProperty("sample_count");
    expect(row).not.toHaveProperty("rawCount");

    // The raw count IS handed to the private-selection mechanism (which owns it),
    // proving it exists but is never surfaced in the released row.
    const segA = mechanism.calls.find((c) => c.method === "selectPartition" && c.rawCount === 2);
    expect(segA).toBeDefined();
  });
});
